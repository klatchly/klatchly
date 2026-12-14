import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { HttpError, isStepUpError, localized, request, StepUpBox, stepUpLocked, useLang, useStepUp } from '../../../client/src/sdk';
import type { LoginTarget, LoginView, SourceName } from '../shapes';
import { useT } from './i18n';

// Reconnecting an account from Settings → Networks (accounts 1.4): a passkey confirmation first (the step-up box on
// top), then the source's login, step by step (POST /api/networks/login, then GET …/<id> every 2 s while a step waits:
// the server holds the long wait on the other side). A QR code comes as a picture drawn by the server; a code to type,
// a form, a browser sign-in (said: done in a Beeper app). Leaving the panel cancels a login still under way; an expired
// code is replaced on a click (a new login). The passkey window (5 minutes) closing mid-login hides nothing that needs
// no confirmation: a code shown stays (the server holds its wait); only a form to send, or a new start, asks again.

const POLL_MS = 2000;
const waiting = (v: LoginView | undefined) => !!v && v.status.startsWith('waiting_for_');
const expiredCode = (v: LoginView) => v.status === 'failed' && /timeout|expire/i.test(v.error?.code ?? '');
/** Its source restarted mid-step and nothing showed whether the sign-in went through. */
const unknownOutcome = (v: LoginView) => v.status === 'failed' && v.error?.code === 'upstream_restarted_unknown';

type Api = { start: (b: Record<string, string>) => Promise<LoginView>; state: (id: string) => Promise<LoginView>; step: (id: string, stepID: string, fields: Record<string, string>) => Promise<LoginView> };
const api: Api = {
  start: (b) => request<LoginView>('POST', '/networks/login', b),
  state: (id) => request<LoginView>('GET', `/networks/login/${id}`),
  step: (id, stepID, fields) => request<LoginView>('POST', `/networks/login/${id}/step`, { stepID, fields }),
};
/** Fire and forget, also while the page goes away. */
const cancel = (id: string) => void fetch(`/api/networks/login/${id}/cancel`, { method: 'POST', keepalive: true, headers: { 'content-type': 'application/json' }, body: '{}' }).catch(() => {});

/** What a login is for: an account to reconnect (its bridge when known), or a target to connect a new account on. */
export interface LoginFor {
  source: string;
  accountID?: string;
  target?: string;
}

/** The panel under an account's card, on its page, or under "Add a network". `name`: the network as the page shows it. */
export function Reconnect({ req, source, name, onClose }: { req: LoginFor; source: SourceName | undefined; name: string; onClose: () => void }) {
  const t = useT();
  const lang = useLang();
  const qc = useQueryClient();
  const step = useStepUp();
  const locked = step.state ? stepUpLocked(step.state) : true;
  const [id, setId] = useState<string | null>(null);
  const [first, setFirst] = useState<LoginView>();
  const [error, setError] = useState<string>();
  const [busy, setBusy] = useState(false);
  const started = useRef(false);

  const q = useQuery({
    queryKey: ['networks', 'login', id],
    queryFn: () => api.state(id!),
    enabled: !!id,
    initialData: first,
    refetchInterval: (query) => (waiting(query.state.data) ? POLL_MS : false),
    retry: (n, e) => !(e instanceof HttpError && e.status === 404) && n < 2,
    gcTime: 0,
  });
  const v = id ? q.data : undefined;
  const gone = q.error instanceof HttpError && q.error.status === 404;

  // The latest login, for the cleanup: one still waiting is cancelled when the panel goes.
  const live = useRef<{ id: string | null; waiting: boolean }>({ id: null, waiting: false });
  live.current = { id, waiting: waiting(v) };
  useEffect(() => () => void (live.current.id && live.current.waiting && cancel(live.current.id)), []);

  // Signed in: the accounts are read again.
  const done = v?.status === 'complete';
  useEffect(() => {
    if (done) void qc.invalidateQueries({ queryKey: ['networks'], predicate: (x) => x.queryKey[1] !== 'login' });
  }, [done, qc]);

  const start = useCallback(async () => {
    if (live.current.id && live.current.waiting) cancel(live.current.id);
    setBusy(true);
    setError(undefined);
    try {
      const r = await api.start({ source: req.source, ...(req.accountID ? { accountID: req.accountID } : {}), ...(req.target ? { target: req.target } : {}) });
      setFirst(r);
      setId(r.id);
    } catch (e) {
      setId(null);
      if (isStepUpError(e)) void step.reload();
      else setError(e instanceof HttpError ? (e.status === 429 ? t.accounts.login.rateLimited : e.code === 'unavailable' ? t.accounts.login.unavailable : t.accounts.login.notStarted) : t.accounts.login.notStarted);
    } finally {
      setBusy(false);
    }
  }, [req.source, req.accountID, req.target, step, t]);

  // Once confirmed, the login starts by itself (the user clicked Reconnect).
  useEffect(() => {
    if (!locked && !started.current) {
      started.current = true;
      void start();
    }
  }, [locked, start]);

  const close = () => {
    if (id && waiting(v)) cancel(id);
    setId(null);
    onClose();
  };

  const hint = v?.hint ? localized(v.hint, lang) : undefined;
  // What needs the passkey: starting (or starting again), and sending a form. A code shown, or the end, does not.
  const showing = !!v && (done || (waiting(v) && v.step?.type !== 'user_input'));
  return (
    <div className="acc-login" data-testid="acc-login" data-status={v?.verifying ? 'verifying' : (v?.status ?? (busy ? 'starting' : 'idle'))} role="region" aria-label={t.accounts.login.title(name)}>
      <p className="acc-login-title">{t.accounts.login.title(name)}</p>
      {locked && step.state && !showing ? (
        <>
          <p className="space-note">{t.accounts.login.stepUp}</p>
          <StepUpBox methods={step.state.methods} onDone={step.reload} testid="acc-login-stepup" />
        </>
      ) : error ? (
        <p className="space-banner warn" data-testid="acc-login-error">
          {error}
        </p>
      ) : gone ? (
        <p className="space-note">{t.accounts.login.gone}</p>
      ) : !v ? (
        <p className="space-note" role="status">
          {t.accounts.login.starting}
        </p>
      ) : (
        <LoginStep v={v} hint={hint} name={name} onSubmit={async (stepID, fields) => void qc.setQueryData(['networks', 'login', id], await api.step(v.id, stepID, fields))} />
      )}
      <div className="acc-login-actions">
        {(error || gone || (v && (v.status === 'failed' || v.status === 'cancelled'))) && !locked && (
          <button type="button" className="space-btn" disabled={busy} data-testid="acc-login-retry" onClick={() => void start()}>
            {v && expiredCode(v) ? t.accounts.login.newCode : t.accounts.login.retry}
          </button>
        )}
        <button type="button" className="text-btn" data-testid="acc-login-close" onClick={close}>
          {done || v?.status === 'waiting_for_cookies' ? t.accounts.login.close : t.accounts.login.cancel}
        </button>
      </div>
      {source?.ok === false && <p className="space-note">{t.accounts.accountSourceDown}</p>}
    </div>
  );
}

/** Seconds left of a code that lives `life` seconds, shown since `at` (ISO); ticks every second. */
function useLeft(at: string | undefined, life: number | undefined): number | undefined {
  const [now, setNow] = useState(Date.now());
  useEffect(() => {
    if (!at || !life) return;
    const i = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(i);
  }, [at, life]);
  if (!at || !life) return undefined;
  return Math.max(0, Math.round(life - (now - Date.parse(at)) / 1000));
}

function LoginStep({ v, hint, name, onSubmit }: { v: LoginView; hint: string | undefined; name: string; onSubmit: (stepID: string, fields: Record<string, string>) => Promise<void> }) {
  const t = useT();
  const left = useLeft(v.shownAt, v.codeLifetime);
  const s = v.step;
  if (v.status === 'complete') {
    return (
      <div className="acc-login-done" data-testid="acc-login-done" role="status">
        <p>
          <span className="acc-dot ok" aria-hidden="true" /> <strong>{t.accounts.login.complete(name)}</strong>
        </p>
        <p className="space-note">{t.accounts.login.completeNote}</p>
      </div>
    );
  }
  if (v.status === 'failed' || v.status === 'cancelled') {
    return (
      <p className="space-banner warn" data-testid="acc-login-failed" data-code={v.error?.code} role="status">
        {unknownOutcome(v) ? t.accounts.login.unknownOutcome : expiredCode(v) ? t.accounts.login.expired : t.accounts.login.failed}
        {v.error?.message && !expiredCode(v) && !unknownOutcome(v) ? ` (${v.error.message})` : ''}
      </p>
    );
  }
  // Its source was lost mid-step (a restart): checking whether it went through; the page keeps asking.
  if (v.verifying) {
    return (
      <div className="acc-login-show" data-testid="acc-login-verifying" role="status">
        <p>{t.accounts.login.verifying}</p>
        <p className="space-note">{t.accounts.login.verifyingNote}</p>
      </div>
    );
  }
  if (v.status === 'waiting_for_cookies' || s?.type === 'cookies') {
    return (
      <p className="space-banner warn" data-testid="acc-login-cookies">
        {t.accounts.login.cookies}
      </p>
    );
  }
  if (s?.type === 'user_input') return <LoginForm key={s.stepID} stepID={s.stepID} instructions={s.instructions} fields={s.fields} onSubmit={onSubmit} />;
  if (s?.type === 'display_and_wait') {
    const d = s.display;
    return (
      <div className="acc-login-show">
        {d.type === 'qr' && <img className="acc-qr-img acc-login-qr" src={`data:image/png;base64,${d.image}`} alt={t.accounts.login.qrAlt} width={256} height={256} data-testid="acc-login-qr" />}
        {d.type === 'code' && (
          <p className="acc-login-code" data-testid="acc-login-code">
            {d.code}
          </p>
        )}
        <p className="acc-login-hint" data-testid="acc-login-hint">
          {hint ?? (d.type === 'qr' ? t.accounts.login.scan : d.type === 'code' ? t.accounts.login.code : d.type === 'emoji' ? t.accounts.login.emoji : s.instructions)}
        </p>
        <p className="space-note" role="status">
          {t.accounts.login.waiting}
          {left !== undefined && left > 0 ? ` · ${t.accounts.login.expiresIn(left)}` : ''}
        </p>
      </div>
    );
  }
  return <p className="space-note">{t.accounts.login.starting}</p>;
}

function LoginForm({ stepID, instructions, fields, onSubmit }: { stepID: string; instructions?: string; fields: { id: string; type?: string; label?: string; placeholder?: string; optional?: boolean }[]; onSubmit: (stepID: string, fields: Record<string, string>) => Promise<void> }) {
  const t = useT();
  const [values, setValues] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState(false);
  const [refused, setRefused] = useState(false);
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setRefused(false);
    try {
      await onSubmit(stepID, Object.fromEntries(fields.map((f) => [f.id, values[f.id] ?? ''])));
    } catch {
      setRefused(true);
    } finally {
      setBusy(false);
    }
  };
  const type = (x?: string) => (x && ['text', 'password', 'email', 'tel', 'number'].includes(x) ? x : 'text');
  return (
    <form className="acc-login-form" onSubmit={(e) => void submit(e)} data-testid="acc-login-form">
      {instructions && <p className="space-note">{instructions}</p>}
      {fields.map((f) => (
        <label key={f.id} className="acc-login-field">
          <span>{f.label ?? f.id}</span>
          <input
            type={type(f.type)}
            required={!f.optional}
            placeholder={f.placeholder}
            autoComplete="off"
            value={values[f.id] ?? ''}
            onChange={(e) => setValues((x) => ({ ...x, [f.id]: e.target.value }))}
          />
        </label>
      ))}
      {refused && <p className="space-banner warn">{t.accounts.login.refused}</p>}
      <button type="submit" className="space-btn" disabled={busy}>
        {t.accounts.login.submit}
      </button>
    </form>
  );
}

/**
 * "Add a network": what the sources can connect (GET /api/networks/login/targets, after the passkey), each with
 * Connect (its login, in place) or, for a sign-in Klatchly cannot show (a browser's), "in the Beeper app". A login
 * open stays open when the passkey window closes (Reconnect asks again only for what needs it): unmounting it would
 * cancel the login under way.
 */
export function AddNetwork({ sources, onClose }: { sources: readonly SourceName[]; onClose: () => void }) {
  const t = useT();
  const step = useStepUp();
  const locked = step.state ? stepUpLocked(step.state) : true;
  const [open, setOpen] = useState<LoginTarget | null>(null);
  const q = useQuery({
    queryKey: ['networks', 'login', 'targets'],
    queryFn: () => request<{ targets: LoginTarget[] }>('GET', '/networks/login/targets'),
    enabled: !locked,
    staleTime: 30_000,
  });
  const kind = (p?: string) => (p ? t.accounts.bridgeKind[p] : undefined);
  const nameOf = (x: LoginTarget) => (kind(x.provider) ? `${x.name} (${kind(x.provider)})` : x.name);
  const list = [...(q.data?.targets ?? [])].sort((x, y) => Number(y.available) - Number(x.available) || x.name.localeCompare(y.name));
  return (
    <div className="acc-login acc-add" data-testid="acc-add" role="region" aria-label={t.accounts.add.title}>
      <p className="acc-login-title">{t.accounts.add.title}</p>
      {locked && step.state && !open ? (
        <>
          <p className="space-note">{t.accounts.login.stepUp}</p>
          <StepUpBox methods={step.state.methods} onDone={step.reload} testid="acc-add-stepup" />
        </>
      ) : open ? (
        <Reconnect req={{ source: open.source, target: open.id }} source={sources.find((x) => x.id === open.source)} name={nameOf(open)} onClose={() => setOpen(null)} />
      ) : q.isError ? (
        <p className="space-banner warn">{t.accounts.unavailable}</p>
      ) : !q.data ? (
        <p className="space-note">{t.accounts.login.starting}</p>
      ) : !list.length ? (
        <p className="space-note">{t.accounts.add.none}</p>
      ) : (
        <>
          <p className="space-note">{t.accounts.add.note}</p>
          <ul className="acc-add-list" data-testid="acc-add-list">
            {list.map((x) => (
              <li key={`${x.source}/${x.id}`} className="acc-add-item" data-testid="acc-add-item" data-target={x.id}>
                <span className="acc-add-name">
                  <strong>{x.name}</strong>
                  {kind(x.provider) && <span className="acc-add-kind"> · {kind(x.provider)}</span>}
                  {x.accountIDs?.length ? <span className="acc-add-kind"> · {t.accounts.add.connected(x.accountIDs.length)}</span> : null}
                </span>
                {x.available ? (
                  <button type="button" className="space-btn" data-testid="acc-add-connect" onClick={() => setOpen(x)}>
                    {t.accounts.add.connect}
                  </button>
                ) : (
                  <span className="space-note acc-add-elsewhere">{t.accounts.add.elsewhere}</span>
                )}
              </li>
            ))}
          </ul>
        </>
      )}
      {!open && (
        <div className="acc-login-actions">
          <button type="button" className="text-btn" data-testid="acc-add-close" onClick={onClose}>
            {t.accounts.login.close}
          </button>
        </div>
      )}
    </div>
  );
}
