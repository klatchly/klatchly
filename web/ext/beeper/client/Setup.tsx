import { useEffect, useState, type FormEvent, type MouseEvent } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useLocation } from 'wouter';
import { dateTimeOf, HttpError, isStepUpError, request, StepUpBox, stepUpLocked, useCatalog, useLang, useStepUp } from '../../../client/src/sdk';
import { setupPageCatalog, type SetupPageMessages } from '../locales/setup';
import type { LostBridgesReply, SetupView, SignedInReply, VerificationView } from '../shapes';
import { VERIFY_STATES } from '../shapes';
import { sasEmojis } from './sas';
import { statusKey } from './launch';
import './setup.css';

// Settings → Beeper (server/setup.ts): beeper-server's state, and getting it back to work from here, phone included.
// One column of steps: Status → Sign in (e-mail, then the code) → Verify (another device, or the recovery key) →
// Syncing → Ready. The page reads GET /api/beeper/setup every 2 s while something is under way (30 s once ready).
// Every action needs a recent sign-in or step-up: the confirmation box shows inline before the first one. Only the
// actions beeper-server offers now are shown. A sign-in to another account than the expected one is never used here
// (the terminal decides); resetting the recovery key and setting up cross-signing stay terminal-only.

const setupKey = ['beeper', 'setup'] as const;
const api = {
  setup: () => request<SetupView>('GET', '/beeper/setup'),
  start: () => request<{ step: 'email'; expectedUserID?: string }>('POST', '/beeper/setup/start'),
  email: (email: string) => request<{ step: 'code'; email: string }>('POST', '/beeper/setup/email', { email }),
  code: (code: string) => request<SignedInReply>('POST', '/beeper/setup/code', { code }),
  verify: () => request<{ verification?: VerificationView }>('POST', '/beeper/setup/verify'),
  action: (id: string, action: 'accept' | 'cancel' | 'sas-start' | 'sas-confirm') => request<{ verification?: VerificationView }>('POST', `/beeper/setup/verifications/${encodeURIComponent(id)}/${action}`),
  recoveryKey: (recoveryKey: string) => request<{ state: string | null }>('POST', '/beeper/setup/recovery-key', { recoveryKey }),
};

type M = SetupPageMessages;

function errorOf(m: M, e: unknown): string {
  if (e instanceof HttpError) {
    if (e.status === 429) return m.errors.rate_limited;
    const k = e.code as keyof M['errors'] | undefined;
    if (k && Object.hasOwn(m.errors, k)) return m.errors[k];
  }
  return m.errors.failed;
}

/** The step the stepper shows as current (0 Status … 4 Ready). */
function stepOf(v: SetupView): number {
  if (v.state === 'signed-out') return 1;
  if (v.state === 'needs-verification' || v.state === 'needs-secrets') return 2;
  if (v.state === 'syncing') return 3;
  if (v.state === 'ready') return 4;
  return 0;
}

export function BeeperSettings() {
  const m = useCatalog(setupPageCatalog);
  const qc = useQueryClient();
  const step = useStepUp();
  const q = useQuery({
    queryKey: setupKey,
    queryFn: api.setup,
    refetchInterval: (query) => (query.state.data?.state === 'ready' ? 30_000 : 2000),
    retry: 1,
  });
  const v = q.data;
  // The banner's state follows what this page reads.
  useEffect(() => {
    if (v) void qc.invalidateQueries({ queryKey: statusKey });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [v?.state, v?.otherAccount, qc]);
  const [note, setNote] = useState<string>();
  const [busy, setBusy] = useState(false);
  const locked = stepUpLocked(step.state);

  /** Runs an action: the page is read again after it, a refusal said in words, a step-up refusal asks to confirm. */
  const act = async <T,>(f: () => Promise<T>): Promise<T | undefined> => {
    setBusy(true);
    setNote(undefined);
    try {
      const r = await f();
      await qc.invalidateQueries({ queryKey: setupKey });
      return r;
    } catch (e) {
      if (isStepUpError(e)) void step.reload();
      else setNote(errorOf(m, e));
      await qc.invalidateQueries({ queryKey: setupKey });
      return undefined;
    } finally {
      setBusy(false);
    }
  };

  if (!v) return <div className="bsetup" data-testid="beeper-setup">{q.isError ? <p className="settings-note">{m.errors.failed}</p> : <p className="settings-hint">{m.state.unknown}</p>}</div>;

  const current = stepOf(v);
  const verifying = !!v.setupState && VERIFY_STATES.includes(v.setupState) && (v.state === 'needs-verification' || v.state === 'needs-secrets');
  const canAct = v.inAppSetup && !v.otherAccount;
  const needsAction = canAct && (v.state === 'signed-out' || verifying);

  return (
    <div className="bsetup" data-testid="beeper-setup" data-state={v.state}>
      <p className="settings-hint bsetup-para">{m.intro}</p>
      <Stepper m={m} current={current} />
      <StatusCard m={m} v={v} onRefresh={() => void qc.invalidateQueries({ queryKey: setupKey })} />

      {v.otherAccount && (
        <p className="bsetup-alert" role="alert" data-testid="beeper-other-account">
          {m.otherAccountText(v.otherAccount)}
        </p>
      )}
      {!v.inAppSetup && (v.state === 'signed-out' || verifying) && <p className="settings-note" data-testid="beeper-setup-disabled">{m.disabledText}</p>}
      {v.state === 'token-rejected' && !v.otherAccount && <p className="settings-note" data-testid="beeper-token-rejected">{m.tokenRejectedText}</p>}
      {v.state === 'down' && <p className="settings-note">{m.downText}</p>}
      {v.state === 'syncing' && (
        <p className="settings-hint bsetup-para" data-testid="beeper-syncing">
          {m.syncingText}
        </p>
      )}
      {v.state === 'ready' && (
        <p className="settings-hint bsetup-para" data-testid="beeper-ready">
          {m.readyText}
        </p>
      )}
      {v.state === 'ready' && <LostBridges m={m} />}

      {needsAction && locked && step.state && <StepUpBox methods={step.state.methods} onDone={step.reload} testid="beeper-stepup" />}
      {note && (
        <p className="bsetup-error" role="alert" data-testid="beeper-setup-error">
          {note}
        </p>
      )}

      {canAct && v.state === 'signed-out' && <SignIn m={m} v={v} busy={busy || locked} act={act} />}
      {canAct && verifying && <Verify m={m} v={v} busy={busy || locked} act={act} />}
    </div>
  );
}

function Stepper({ m, current }: { m: M; current: number }) {
  const labels = [m.steps.status, m.steps.signIn, m.steps.verify, m.steps.syncing, m.steps.ready];
  return (
    <ol className="bsetup-steps" data-testid="beeper-steps">
      {labels.map((l, i) => (
        <li key={l} className={`bsetup-step ${i < current ? 'done' : ''} ${i === current ? 'current' : ''}`} aria-current={i === current ? 'step' : undefined}>
          <span className="bsetup-step-dot" aria-hidden="true">
            {i < current ? '✓' : i + 1}
          </span>
          <span className="bsetup-step-label">{l}</span>
        </li>
      ))}
    </ol>
  );
}

function StatusCard({ m, v, onRefresh }: { m: M; v: SetupView; onRefresh: () => void }) {
  const yes = (b: boolean | undefined) => (b === undefined ? '—' : b ? m.card.yes : m.card.no);
  const rows: [string, string, string][] = [
    ['account', m.card.account, v.userID ?? v.expectedUserID ?? '—'],
    ['device', m.card.device, v.deviceID ?? '—'],
    ['verified', m.card.verified, yes(v.e2ee?.verified)],
    ['first-sync', m.card.firstSync, yes(v.e2ee?.firstSyncDone)],
    ['version', m.card.version, v.version ?? '—'],
    ['token', m.card.token, v.tokenSource === 'data' ? m.card.tokenData : v.tokenSource === 'secret' ? m.card.tokenSecret : m.card.tokenNone],
    ['since', m.card.since, dateTimeOf(v.since)],
  ];
  return (
    <section className="space-card bsetup-card" data-testid="beeper-status-card" aria-labelledby="bsetup-card-h">
      <h3 className="space-h" id="bsetup-card-h">
        <span>{`${m.card.title}:`}</span>
        <span className={`bsetup-state ${v.state}`} data-testid="beeper-state">
          {m.state[v.state]}
        </span>
      </h3>
      <dl className="bsetup-facts">
        {rows.map(([id, k, val]) => (
          <div className="bsetup-fact" key={id} data-testid={`beeper-fact-${id}`}>
            <dt>{k}</dt>
            <dd>{val}</dd>
          </div>
        ))}
      </dl>
      <button type="button" className="text-btn" onClick={onRefresh} data-testid="beeper-refresh">
        {m.refresh}
      </button>
    </section>
  );
}

type Act = <T>(f: () => Promise<T>) => Promise<T | undefined>;

function SignIn({ m, v, busy, act }: { m: M; v: SetupView; busy: boolean; act: Act }) {
  const [email, setEmail] = useState('');
  const [code, setCode] = useState('');
  const [left, setLeft] = useState<number>();
  const flow = v.flow;
  const sendEmail = async (e: FormEvent) => {
    e.preventDefault();
    if (await act(() => api.email(email.trim()))) setEmail('');
  };
  const sendCode = async (e: FormEvent) => {
    e.preventDefault();
    const typed = code.trim();
    setCode('');
    await act(async () => {
      try {
        return await api.code(typed);
      } catch (err) {
        if (err instanceof HttpError && err.code === 'code_rejected' && v.flow) setLeft(Math.max(0, v.flow.codesLeft - 1));
        throw err;
      }
    });
  };
  return (
    <section className="bsetup-section" data-testid="beeper-signin">
      <h2 className="set-group-title">{m.signIn.title}</h2>
      <p className="settings-hint bsetup-para" data-testid="beeper-expected">
        {v.expectedUserID ? m.signIn.expected(v.expectedUserID) : m.signIn.noExpected}
      </p>
      <p className="settings-hint bsetup-para">{m.signIn.sameAccount}</p>
      {!flow && (
        <button type="button" className="text-btn primary bsetup-wide" disabled={busy} data-testid="beeper-signin-start" onClick={() => void act(api.start)}>
          {m.signIn.start}
        </button>
      )}
      {flow?.step === 'email' && (
        <form className="bsetup-form" onSubmit={(e) => void sendEmail(e)}>
          <label className="bsetup-field">
            <span className="bsetup-label">{m.signIn.email}</span>
            <input
              className="bsetup-input"
              type="email"
              inputMode="email"
              autoComplete="email"
              autoCapitalize="none"
              spellCheck={false}
              required
              value={email}
              disabled={busy}
              data-testid="beeper-signin-email"
              onChange={(e) => setEmail(e.target.value)}
            />
          </label>
          <button type="submit" className="text-btn primary bsetup-wide" disabled={busy || !email.trim()} data-testid="beeper-signin-send">
            {m.signIn.sendCode}
          </button>
        </form>
      )}
      {flow?.step === 'code' && (
        <form className="bsetup-form" onSubmit={(e) => void sendCode(e)}>
          {flow.email && <p className="settings-hint bsetup-para">{m.signIn.codeSent(flow.email)}</p>}
          <label className="bsetup-field">
            <span className="bsetup-label">{m.signIn.code}</span>
            <input
              className="bsetup-input bsetup-code"
              type="text"
              inputMode="numeric"
              autoComplete="one-time-code"
              autoCapitalize="none"
              spellCheck={false}
              maxLength={64}
              required
              value={code}
              disabled={busy}
              data-testid="beeper-signin-code"
              onChange={(e) => setCode(e.target.value)}
            />
          </label>
          {left !== undefined && left > 0 && <p className="bsetup-error">{m.signIn.codesLeft(left)}</p>}
          <button type="submit" className="text-btn primary bsetup-wide" disabled={busy || !code.trim()} data-testid="beeper-signin-confirm">
            {m.signIn.confirm}
          </button>
          <p className="settings-hint bsetup-para">{m.signIn.otherDevices}</p>
        </form>
      )}
    </section>
  );
}

const ACTIVE = new Set(['requested', 'ready', 'sas_ready', 'qr_scanned']);

function Verify({ m, v, busy, act }: { m: M; v: SetupView; busy: boolean; act: Act }) {
  const lang = useLang();
  const [numbers, setNumbers] = useState(false);
  const [key, setKey] = useState('');
  const [recoveryOk, setRecoveryOk] = useState(false);
  const open = v.verifications.filter((x) => ACTIVE.has(x.state));
  const ended = v.verifications.filter((x) => x.state === 'cancelled' || x.state === 'error');
  const done = v.verifications.some((x) => x.state === 'done');
  const has = (x: VerificationView, a: string) => x.availableActions.includes(a);
  const sendKey = async (e: FormEvent) => {
    e.preventDefault();
    const typed = key;
    // Forwarded once, then dropped: the field is emptied whatever the answer.
    setKey('');
    if (await act(() => api.recoveryKey(typed))) setRecoveryOk(true);
  };
  return (
    <section className="bsetup-section" data-testid="beeper-verify">
      <h2 className="set-group-title">{m.verify.title}</h2>
      <p className="settings-hint bsetup-para">{m.verify.intro}</p>
      {v.setupState === 'needs-cross-signing-setup' && <p className="settings-note">{m.verify.crossSigning}</p>}

      {open.map((x) => (
        <div className="space-card bsetup-verification" key={x.id} data-testid="beeper-verification" data-state={x.state} data-direction={x.direction}>
          {x.direction === 'incoming' && x.state === 'requested' && <p className="bsetup-para">{m.verify.incoming(x.otherDevice?.name ?? x.otherDevice?.id ?? m.verify.anotherDevice)}</p>}
          {x.direction === 'outgoing' && x.state === 'requested' && (
            <>
              <p className="bsetup-para" data-testid="beeper-verify-waiting">
                {m.verify.waiting}
              </p>
              <p className="settings-hint bsetup-para">{m.verify.anotherHint}</p>
            </>
          )}
          {x.state === 'sas_ready' && x.emojis && (
            <>
              <p className="settings-hint bsetup-para">{m.verify.compareHint}</p>
              {numbers && x.decimals ? (
                <p className="bsetup-decimals" data-testid="beeper-sas-decimals">
                  {x.decimals}
                </p>
              ) : (
                <ul className="bsetup-emojis" data-testid="beeper-sas-emojis">
                  {sasEmojis(x.emojis, lang).map((e, i) => (
                    <li className="bsetup-emoji" key={i} data-testid="beeper-sas-emoji">
                      <span className="bsetup-emoji-glyph" aria-hidden="true">
                        {e.emoji}
                      </span>
                      <span className="bsetup-emoji-name">{e.name ?? e.emoji}</span>
                    </li>
                  ))}
                </ul>
              )}
              {x.decimals && (
                <button type="button" className="text-btn" onClick={() => setNumbers(!numbers)} data-testid="beeper-sas-toggle">
                  {numbers ? m.verify.showEmojis : m.verify.showNumbers}
                </button>
              )}
            </>
          )}
          {x.state === 'sas_ready' && !has(x, 'sas.confirm') && <p className="bsetup-para" data-testid="beeper-confirm-other">{m.verify.confirmOther}</p>}
          <div className="bsetup-actions">
            {has(x, 'accept') && (
              <button type="button" className="text-btn primary" disabled={busy} data-testid="beeper-verify-accept" onClick={() => void act(() => api.action(x.id, 'accept'))}>
                {m.verify.accept}
              </button>
            )}
            {has(x, 'sas.start') && (
              <button type="button" className="text-btn primary" disabled={busy} data-testid="beeper-sas-start" onClick={() => void act(() => api.action(x.id, 'sas-start'))}>
                {m.verify.compare}
              </button>
            )}
            {has(x, 'sas.confirm') && (
              <button type="button" className="text-btn primary" disabled={busy} data-testid="beeper-sas-match" onClick={() => void act(() => api.action(x.id, 'sas-confirm'))}>
                {m.verify.match}
              </button>
            )}
            {has(x, 'cancel') && (
              <button type="button" className="text-btn danger" disabled={busy} data-testid={x.state === 'sas_ready' ? 'beeper-sas-nomatch' : 'beeper-verify-decline'} onClick={() => void act(() => api.action(x.id, 'cancel'))}>
                {x.state === 'sas_ready' ? m.verify.noMatch : m.verify.decline}
              </button>
            )}
          </div>
        </div>
      ))}

      {!open.length && ended.length > 0 && (
        <p className="bsetup-error" data-testid="beeper-verify-stopped">
          {m.verify.stopped}
          {ended[0]!.error ? `: ${ended[0]!.error}` : ''}
        </p>
      )}
      {done && !open.length && <p className="bsetup-para" data-testid="beeper-verify-done">{m.verify.done}</p>}
      {!open.length && (
        <button type="button" className="text-btn primary bsetup-wide" disabled={busy} data-testid="beeper-verify-another" onClick={() => void act(api.verify)}>
          {ended.length ? m.verify.startAgain : m.verify.another}
        </button>
      )}

      <details className="bsetup-recovery" data-testid="beeper-recovery">
        <summary>{m.verify.recovery}</summary>
        <p className="settings-hint bsetup-para">{m.verify.recoveryHint}</p>
        <form className="bsetup-form" onSubmit={(e) => void sendKey(e)}>
          <label className="bsetup-field">
            <span className="bsetup-label">{m.verify.recoveryField}</span>
            <input
              className="bsetup-input"
              type="password"
              autoComplete="off"
              autoCapitalize="none"
              spellCheck={false}
              maxLength={512}
              value={key}
              disabled={busy}
              data-testid="beeper-recovery-key"
              onChange={(e) => setKey(e.target.value)}
            />
          </label>
          <button type="submit" className="text-btn primary bsetup-wide" disabled={busy || !key.trim()} data-testid="beeper-recovery-send">
            {m.verify.recoverySend}
          </button>
        </form>
        {recoveryOk && <p className="bsetup-para">{m.verify.recoveryDone}</p>}
      </details>
      <p className="settings-hint bsetup-para">{m.verify.terminalOnly}</p>
    </section>
  );
}

/**
 * Once ready: the local bridges that lost their account (beeper-server signed in again as a new device), each with a
 * link to Settings → Networks, where their card offers Reconnect (the accounts package, when it is on).
 */
const NETWORKS = '/settings/ext/accounts/networks';
function LostBridges({ m }: { m: SetupPageMessages }) {
  const [, navigate] = useLocation();
  const q = useQuery({ queryKey: ['beeper', 'lost-bridges'], queryFn: () => request<LostBridgesReply>('GET', '/beeper/setup/lost-bridges'), staleTime: 30_000 });
  const list = q.data?.bridges ?? [];
  if (!list.length) return null;
  const open = (e: MouseEvent) => {
    if (e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
    e.preventDefault();
    navigate(NETWORKS);
  };
  return (
    <div className="bsetup-lost" data-testid="beeper-lost-bridges">
      <p className="bsetup-para"><strong>{m.lostTitle}</strong></p>
      <p className="settings-hint bsetup-para">{m.lostText}</p>
      <ul className="bsetup-lost-list">
        {list.map((b) => (
          <li key={b.id}>
            <span>{m.lostItem(b.name)}</span>{' '}
            <a href={NETWORKS} className="text-btn primary" data-testid="beeper-lost-reconnect" onClick={open}>
              {m.lostOpen(b.name)}
            </a>
          </li>
        ))}
      </ul>
    </div>
  );
}
