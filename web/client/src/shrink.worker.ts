import { runShrink, type ShrinkRequest } from './shrink';
import { canvasEnv } from './shrinkcanvas';

// The worker of a shrink or a conversion (shrinkrun.ts): one job per worker, which the page ends when done or
// cancelled (a hostile picture that takes the decoder long only ever holds this worker, never the page). A same-origin
// module of the build (CSP worker-src 'self', no eval).

export interface WorkerJob extends ShrinkRequest {
  file: Blob;
}

const scope = self as unknown as { postMessage(m: unknown): void; onmessage: ((e: MessageEvent<WorkerJob>) => void) | null };
scope.onmessage = async (e: MessageEvent<WorkerJob>) => {
  const { file, ...req } = e.data;
  const result = await runShrink(req, canvasEnv(file), (done, of) => scope.postMessage({ progress: done / of }));
  scope.postMessage({ result });
};
