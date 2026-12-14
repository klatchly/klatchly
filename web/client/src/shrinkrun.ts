import { MAX_RUNNING, runShrink, slots, type ShrinkOutcome, type ShrinkRequest } from './shrink';
import type { WorkerJob } from './shrink.worker';

// Runs a shrink or a conversion (shrink.ts) off the page: in a worker of its own (shrink.worker.ts, same origin,
// OffscreenCanvas), ended when done, cancelled or past TIMEOUT_MS; in the page only where workers cannot draw (no
// OffscreenCanvas: older Safari), with a pause between attempts so the page stays responsive. MAX_RUNNING at a time
// (shrink.ts slots): the others wait their turn (their TIMEOUT_MS starts with it), so several large photos attached
// at once never decode together.

const TIMEOUT_MS = 90_000;

export interface ShrinkJob {
  promise: Promise<ShrinkOutcome<Blob>>;
  /**
   * Stops it (the worker is ended; one in the page stops at its next attempt): its result is to be ignored. Its
   * promise may then never settle (when stopped before its turn).
   */
  abort: () => void;
}

const workerCanDraw = () =>
  typeof Worker !== 'undefined' && typeof OffscreenCanvas !== 'undefined' && typeof OffscreenCanvas.prototype.convertToBlob === 'function';

function inPage(file: Blob, req: ShrinkRequest, progress?: (f: number) => void): ShrinkJob {
  let stopped = false;
  const promise = (async () => {
    const { canvasEnv } = await import('./shrinkcanvas');
    const env = canvasEnv(file);
    const pause = () => new Promise<void>((ok) => setTimeout(ok, 0));
    const out = await runShrink(req, { ...env, encode: async (d, a) => (await pause(), stopped ? null : env.encode(d, a)) }, (done, of) => progress?.(done / of));
    return out;
  })();
  return { promise, abort: () => void (stopped = true) };
}

const running = slots(MAX_RUNNING);

/** Makes `file` fit `req` (or converts it), reporting the share of attempts made, once its turn comes. */
export function shrinkImage(file: Blob, req: ShrinkRequest, progress?: (f: number) => void): ShrinkJob {
  const slot = running.take();
  let job: ShrinkJob | undefined;
  let stopped = false;
  const promise = slot.ready.then(() => {
    if (stopped) return new Promise<never>(() => {});
    job = start(file, req, progress);
    return job.promise;
  });
  // Its turn ends when its work does (a worker ended settles at once; a run in the page, at its next attempt).
  promise.then(slot.release, slot.release);
  return {
    promise,
    abort: () => {
      stopped = true;
      if (job) job.abort();
      else slot.release(); // leaves the line
    },
  };
}

function start(file: Blob, req: ShrinkRequest, progress?: (f: number) => void): ShrinkJob {
  if (!workerCanDraw()) return inPage(file, req, progress);
  let worker: Worker;
  try {
    worker = new Worker(new URL('./shrink.worker.ts', import.meta.url), { type: 'module' });
  } catch {
    return inPage(file, req, progress);
  }
  let timer: ReturnType<typeof setTimeout> | undefined;
  const end = () => {
    clearTimeout(timer);
    worker.terminate();
  };
  let stop = end;
  const promise = new Promise<ShrinkOutcome<Blob>>((resolve) => {
    stop = () => {
      end();
      resolve({ ok: false, reason: 'failed' });
    };
    timer = setTimeout(() => {
      end();
      resolve({ ok: false, reason: 'failed' });
    }, TIMEOUT_MS);
    worker.onmessage = (e: MessageEvent<{ progress?: number; result?: ShrinkOutcome<Blob> }>) => {
      if (e.data.result) {
        end();
        resolve(e.data.result);
      } else if (typeof e.data.progress === 'number') progress?.(e.data.progress);
    };
    // The worker could not start or crashed (out of memory): reported, never retried on the page.
    worker.onerror = (e) => {
      e.preventDefault();
      end();
      resolve({ ok: false, reason: 'failed' });
    };
    const job: WorkerJob = { file, ...req };
    worker.postMessage(job);
  });
  return { promise, abort: () => stop() };
}
