import { useEffect, useMemo, useState, type FormEvent, type ReactNode } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useLocation } from 'wouter';
import {
  HttpError,
  isStepUpError,
  networkName,
  prefillDraft,
  relativeTime,
  StepUpBox,
  StepUpLeft,
  stepUpLocked,
  useStepUp,
  type SpaceListProps,
  type SpaceMainProps,
} from '../../../client/src/sdk';
import { MAX_NAME, PERMISSIONS, slugFrom, slugOK, visible, type ConsentInfo, type McpState, type Permission, type PickChat, type Profile, type ProfileDraft } from '../shapes';
import { keys, mcpApi, type ProfileBody } from './api';
import { useT, type T } from './i18n';
import './mcp.css';

// The Mcp chunk: Settings → Agents (MCP) (profiles, tokens, connected apps, proposed replies, activity) and the OAuth
// consent page (/mcp?response_type=code&client_id=…), where the owner names an agent and picks its profile (or makes
// one right there; fixed when the client was given a profile's own address; made right there when no profile has that
// address yet).
// What the server decides is decided there; this page only shows and asks.

type S = T['mcp']['settings'];

function errorText(table: Readonly<Record<string, string>> & { failed: string; rate_limited?: string }, e: unknown): string {
  if (e instanceof HttpError && e.code && Object.hasOwn(table, e.code)) return table[e.code]!;
  if (e instanceof HttpError && e.status === 429 && table.rate_limited) return table.rate_limited;
  return table.failed;
}

/** A value to copy as is (an address, a header, a command), with its Copy button. */
function Copyable({ value, label, s, testid }: { value: string; label?: string; s: S; testid: string }) {
  const [note, setNote] = useState<string>();
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(value);
      setNote(s.copied);
    } catch {
      setNote(s.copyFailed);
    }
  };
  return (
    <div className="mcp-copy">
      <code className="mcp-code" data-testid={testid}>
        {value}
      </code>
      <button type="button" className="text-btn" onClick={() => void copy()} data-testid={`${testid}-copy`}>
        {label ?? s.copy}
      </button>
      {note && (
        <span className="settings-hint mcp-small" role="status">
          {note}
        </span>
      )}
    </div>
  );
}

const sourceName = (id: string) => (id ? id.charAt(0).toUpperCase() + id.slice(1) : '?');

/** One line saying what a profile sees. */
function viewSummary(p: ProfileDraft, s: S): string {
  if (p.all && !p.exclude?.length) return s.everything;
  const parts: string[] = [];
  if (p.all) parts.push(s.everything);
  if (p.connectors?.length) parts.push(p.connectors.map(sourceName).join(', '));
  if (p.networks?.length) parts.push(p.networks.map(networkName).join(', '));
  if (p.types?.length) parts.push(p.types.map((x) => (x === 'group' ? s.group : s.single)).join(', '));
  if (p.chats?.length) parts.push(`+${s.chatsCount(p.chats.length)}`);
  if (p.exclude?.length) parts.push(`−${s.chatsCount(p.exclude.length)}`);
  return parts.join(' · ') || s.nothing;
}

const permsSummary = (p: ProfileDraft, s: S) => (p.permissions.length ? p.permissions.map((x) => s.perm[x]).join(', ') : s.readOnly);

// ── Settings → Agents (MCP) ──

export function McpSettings() {
  const t = useT();
  const s = t.mcp.settings;
  const qc = useQueryClient();
  const step = useStepUp();
  const state = useQuery({ queryKey: keys.state, queryFn: mcpApi.state, refetchInterval: 30_000 });
  const [editing, setEditing] = useState<Profile | 'new'>();
  const [note, setNote] = useState<string>();
  const [made, setMade] = useState<{ token: string; name: string; profileID: string }>();
  const [tokenName, setTokenName] = useState('');
  const [tokenProfile, setTokenProfile] = useState('');
  const [busy, setBusy] = useState(false);
  const [, navigate] = useLocation();
  // The chats, for the editor's picker and the profiles' counts (loaded once the page shows).
  const chats = useQuery({ queryKey: keys.chats, queryFn: mcpApi.chats, staleTime: 60_000 });

  if (state.isError) return <p className="settings-note">{s.error.failed}</p>;
  if (!state.data || !step.state) return null;
  const data = state.data;
  const locked = stepUpLocked(step.state);
  const profileName = (id: string) => data.profiles.find((p) => p.id === id)?.name ?? '?';
  const all = chats.data?.chats;

  /** Runs a change; its answer (the whole state) replaces the page's. */
  const run = async (f: () => Promise<McpState>, done?: string) => {
    setNote(undefined);
    try {
      qc.setQueryData(keys.state, await f());
      if (done) setNote(done);
      return true;
    } catch (err) {
      if (isStepUpError(err)) void step.reload();
      setNote(errorText(s.error, err));
      void qc.invalidateQueries({ queryKey: keys.state });
      return false;
    }
  };

  const createToken = async (e: FormEvent) => {
    e.preventDefault();
    setNote(undefined);
    setBusy(true);
    try {
      const r = await mcpApi.createToken(tokenName.trim(), tokenProfile || data.profiles[0]?.id || '');
      qc.setQueryData(keys.state, r.state);
      setMade({ token: r.token, name: r.item.name, profileID: r.item.profileID });
      setTokenName('');
    } catch (err) {
      if (isStepUpError(err)) void step.reload();
      setNote(errorText(s.error, err));
    } finally {
      setBusy(false);
    }
  };

  // Claude Code's command with a profile's own address (a token works there and on the generic one): one server name
  // per profile, so several can be added side by side.
  const command = (slug: string, token: string) => `claude mcp add --transport http klatchly-${slug} ${data.addressBase}${slug} --header "Authorization: Bearer ${token}"`;
  const madeSlug = made && data.profiles.find((p) => p.id === made.profileID)?.slug;

  return (
    <div className="mcp-page" data-testid="mcp-settings">
      <p className="settings-hint mcp-para">{s.intro}</p>

      <h2 className="set-group-title">{s.endpointTitle}</h2>
      <Copyable value={data.endpoint} s={s} testid="mcp-endpoint" />

      <h2 className="set-group-title">{s.connectTitle}</h2>
      <p className="settings-hint mcp-para">{s.connectOAuth}</p>
      <p className="settings-hint mcp-para">{s.connectToken}</p>
      <pre className="mcp-pre" data-testid="mcp-command">{command(s.slugPlaceholder, '<token>')}</pre>

      {locked ? <StepUpBox methods={step.state.methods} onDone={step.reload} testid="mcp-stepup" /> : <StepUpLeft state={step.state} />}

      {/* Profiles */}
      <h2 className="set-group-title">{s.profilesTitle}</h2>
      <p className="settings-hint mcp-para">{s.profilesHint}</p>
      <div className="set-group" data-testid="mcp-profiles">
        {!data.profiles.length && <p className="settings-hint mcp-empty">{s.noProfiles}</p>}
        {data.profiles.map((p) => (
          <div className="set-row" key={p.id} data-testid="mcp-profile">
            <div className="set-text">
              <span className="set-label">{p.name}</span>
              <Copyable value={`${data.addressBase}${p.slug}`} s={s} testid="mcp-profile-address" />
              <p className="settings-hint mcp-meta">{viewSummary(p, s)}</p>
              <p className="settings-hint mcp-meta">
                {all ? `${s.inView(all.filter((c) => visible(p, c)).length)} · ` : ''}
                {permsSummary(p, s)}
              </p>
            </div>
            <div className="set-control">
              <button type="button" className="text-btn" disabled={locked} data-testid="mcp-profile-edit" onClick={() => setEditing(p)}>
                {s.edit}
              </button>
              <button
                type="button"
                className="text-btn danger"
                data-testid="mcp-profile-delete"
                onClick={() => {
                  if (window.confirm(s.deleteConfirm(p.name))) void run(() => mcpApi.deleteProfile(p.id));
                }}
              >
                {s.delete}
              </button>
            </div>
          </div>
        ))}
      </div>
      {editing ? (
        <ProfileEditor
          key={editing === 'new' ? 'new' : editing.id}
          s={s}
          initial={editing === 'new' ? undefined : editing}
          addressBase={data.addressBase}
          taken={data.profiles.filter((x) => editing === 'new' || x.id !== editing.id).map((x) => x.slug)}
          chats={all}
          chatsFailed={chats.isError}
          disabled={locked}
          onCancel={() => setEditing(undefined)}
          onSave={async (body) => {
            const ok = await run(() => (editing === 'new' ? mcpApi.createProfile(body) : mcpApi.updateProfile(editing.id, body)));
            if (ok) setEditing(undefined);
          }}
        />
      ) : (
        <button type="button" className="text-btn primary" disabled={locked} data-testid="mcp-profile-new" onClick={() => setEditing('new')}>
          {s.newProfile}
        </button>
      )}

      {/* Tokens */}
      <h2 className="set-group-title">{s.tokensTitle}</h2>
      <p className="settings-hint mcp-para">{s.tokensHint}</p>
      <div className="set-group" data-testid="mcp-tokens">
        {!data.tokens.length && <p className="settings-hint mcp-empty">{s.noTokens}</p>}
        {data.tokens.map((k) => (
          <div className="set-row" key={k.id} data-testid="mcp-token">
            <div className="set-text">
              <span className="set-label">{k.name}</span>
              <p className="settings-hint mcp-meta">
                {profileName(k.profileID)} · {s.made(relativeTime(k.createdAt))} · {k.lastUsedAt ? s.used(relativeTime(k.lastUsedAt)) : s.neverUsed}
              </p>
            </div>
            <div className="set-control">
              <button
                type="button"
                className="text-btn danger"
                data-testid="mcp-token-revoke"
                onClick={() => {
                  if (window.confirm(s.revokeConfirm(k.name))) void run(() => mcpApi.revokeToken(k.id));
                }}
              >
                {s.revoke}
              </button>
            </div>
          </div>
        ))}
      </div>
      {made && (
        <section className="space-card mcp-made" data-testid="mcp-made" aria-labelledby="mcp-made-h">
          <h3 className="space-h" id="mcp-made-h">
            {s.createdTitle} · {made.name}
          </h3>
          <p className="settings-hint">{s.createdHint}</p>
          <Copyable value={`Bearer ${made.token}`} label={s.copyHeader} s={s} testid="mcp-token-value" />
          {madeSlug && <Copyable value={command(madeSlug, made.token)} label={s.copyCommand} s={s} testid="mcp-token-command" />}
          <button type="button" className="text-btn" data-testid="mcp-made-hide" onClick={() => setMade(undefined)}>
            {s.hide}
          </button>
        </section>
      )}
      {data.profiles.length > 0 && (
        <form className="mcp-form" onSubmit={(e) => void createToken(e)}>
          <label className="mcp-field">
            <span className="mcp-label">{s.tokenName}</span>
            <input
              className="mcp-input"
              value={tokenName}
              maxLength={MAX_NAME}
              placeholder={s.tokenNamePlaceholder}
              autoComplete="off"
              disabled={locked || busy}
              data-testid="mcp-token-name"
              onChange={(e) => setTokenName(e.target.value)}
            />
          </label>
          <label className="mcp-field">
            <span className="mcp-label">{s.profileLabel}</span>
            <select className="mcp-input" value={tokenProfile || data.profiles[0]!.id} disabled={locked || busy} data-testid="mcp-token-profile" onChange={(e) => setTokenProfile(e.target.value)}>
              {data.profiles.map((p) => (
                <option key={p.id} value={p.id}>
                  {p.name}
                </option>
              ))}
            </select>
          </label>
          <button type="submit" className="text-btn primary" disabled={locked || busy || !tokenName.trim()} data-testid="mcp-token-create">
            {busy ? s.creating : s.create}
          </button>
        </form>
      )}

      {/* Connected apps (OAuth) */}
      <h2 className="set-group-title">{s.grantsTitle}</h2>
      <p className="settings-hint mcp-para">{s.grantsHint}</p>
      <div className="set-group" data-testid="mcp-grants">
        {!data.grants.length && <p className="settings-hint mcp-empty">{s.noGrants}</p>}
        {data.grants.map((g) => (
          <div className="set-row" key={g.id} data-testid="mcp-grant">
            <div className="set-text">
              <span className="set-label">{g.name}</span>
              <p className="settings-hint mcp-meta">{s.via(g.clientName, g.redirectHost)}</p>
              <p className="settings-hint mcp-meta">
                {s.made(relativeTime(g.createdAt))} · {g.lastUsedAt ? s.used(relativeTime(g.lastUsedAt)) : s.neverUsed}
              </p>
            </div>
            <div className="set-control">
              {g.bound ? (
                // Made at its profile's own address: it keeps that profile (edit the profile to change what it sees).
                <span className="mcp-small" title={s.boundHint} data-testid="mcp-grant-bound">
                  {s.bound(profileName(g.profileID))}
                </span>
              ) : (
                <select
                  className="mcp-input mcp-select"
                  aria-label={s.changeProfile}
                  value={g.profileID}
                  disabled={locked}
                  data-testid="mcp-grant-profile"
                  onChange={(e) => void run(() => mcpApi.updateGrant(g.id, e.target.value))}
                >
                  {data.profiles.map((p) => (
                    <option key={p.id} value={p.id}>
                      {p.name}
                    </option>
                  ))}
                </select>
              )}
              <button
                type="button"
                className="text-btn danger"
                data-testid="mcp-grant-revoke"
                onClick={() => {
                  if (window.confirm(s.revokeConfirm(g.name))) void run(() => mcpApi.revokeGrant(g.id));
                }}
              >
                {s.revoke}
              </button>
            </div>
          </div>
        ))}
        {data.unusedClients > 0 && (
          <div className="set-row" data-testid="mcp-unused-clients">
            <div className="set-text">
              <p className="settings-hint mcp-meta">{s.unusedClients(data.unusedClients)}</p>
            </div>
            <div className="set-control">
              <button type="button" className="text-btn" data-testid="mcp-unused-forget" onClick={() => void run(() => mcpApi.forgetUnusedClients())}>
                {s.forgetUnused}
              </button>
            </div>
          </div>
        )}
      </div>

      {/* Proposed replies */}
      <h2 className="set-group-title">{s.draftsTitle}</h2>
      <div className="set-group" data-testid="mcp-drafts">
        {!data.drafts.length && <p className="settings-hint mcp-empty">{s.noDrafts}</p>}
        {data.drafts.map((d) => (
          <div className="set-row" key={d.id} data-testid="mcp-draft">
            <div className="set-text">
              <span className="set-label">{s.draftFrom(d.agent, d.chatTitle || '?')}</span>
              <p className="mcp-draft-text">{d.text}</p>
              <p className="settings-hint mcp-meta">{relativeTime(d.createdAt)}</p>
            </div>
            <div className="set-control">
              <button
                type="button"
                className="text-btn primary"
                data-testid="mcp-draft-open"
                onClick={() => {
                  prefillDraft(d.chatID, d.text);
                  void mcpApi.dropDraft(d.id).then((st) => qc.setQueryData(keys.state, st), () => {});
                  navigate(`/chat/${encodeURIComponent(d.chatID)}`);
                }}
              >
                {s.open}
              </button>
              <button type="button" className="text-btn danger" data-testid="mcp-draft-drop" onClick={() => void run(() => mcpApi.dropDraft(d.id))}>
                {s.drop}
              </button>
            </div>
          </div>
        ))}
      </div>

      {/* Activity */}
      <h2 className="set-group-title">{s.activityTitle}</h2>
      <p className="settings-hint mcp-para">{s.activityHint}</p>
      <div className="set-group" data-testid="mcp-activity">
        {!data.activity.length && <p className="settings-hint mcp-empty">{s.noActivity}</p>}
        {data.activity.length > 0 && (
          <ul className="mcp-activity">
            {data.activity.map((a, i) => (
              <li key={`${a.at}-${i}`} className={a.ok ? undefined : 'mcp-refused'}>
                <span className="mcp-small">{relativeTime(a.at)}</span> <strong>{a.agent}</strong> {a.tool}
                {a.chatID ? ` · ${all?.find((c) => c.id === a.chatID)?.title ?? a.chatID.slice(0, 6)}` : ''}
                {a.ok ? '' : ` · ${s.failedCall}`}
              </li>
            ))}
          </ul>
        )}
      </div>

      {note && (
        <p className="settings-note mcp-note" role="status" data-testid="mcp-note">
          {note}
        </p>
      )}
    </div>
  );
}

// ── The profile editor ──

function toggle<V>(list: readonly V[] | undefined, v: V, on: boolean): V[] {
  const rest = (list ?? []).filter((x) => x !== v);
  return on ? [...rest, v] : rest;
}

function Check({ label, checked, onChange, testid, disabled, children }: { label: string; checked: boolean; onChange: (on: boolean) => void; testid?: string; disabled?: boolean; children?: ReactNode }) {
  return (
    <label className="mcp-check">
      <input type="checkbox" checked={checked} disabled={disabled} data-testid={testid} onChange={(e) => onChange(e.target.checked)} />
      <span>{label}</span>
      {children}
    </label>
  );
}

/**
 * The body to save from what the editor holds (empty lists and false flags dropped), or null while something is off
 * (no name, a day count or an address name that cannot be).
 */
function cleanBody(p: ProfileBody, since: string, slug: string, taken: readonly string[]): ProfileBody | null {
  const days = since.trim() ? Number(since) : undefined;
  if (days !== undefined && !(Number.isInteger(days) && days >= 1 && days <= 3650)) return null;
  if (!p.name.trim() || !slugOK(slug) || taken.includes(slug)) return null;
  const body: ProfileBody = { ...p, name: p.name.trim(), slug };
  delete body.sinceDays;
  if (days) body.sinceDays = days;
  for (const k of ['connectors', 'networks', 'types', 'chats', 'exclude'] as const) if (!body[k]?.length) delete body[k];
  if (!body.all) delete body.all;
  if (!body.archived) delete body.archived;
  return body;
}

/**
 * A profile's rules: its name and address, its view (with a preview of the conversations in it), its permissions.
 * In Settings, a form with Save; on the consent page (`embedded`), the same fields without buttons, the body handed
 * up at each change (null while incomplete) and the address fixed (`fixedSlug`: the one the client was given).
 */
function ProfileEditor({
  s,
  initial,
  addressBase,
  taken,
  fixedSlug,
  chats,
  chatsFailed,
  disabled,
  onSave,
  onCancel,
  embedded,
}: {
  s: S;
  initial?: Profile;
  addressBase: string;
  /** The other profiles' address names (a new one must differ). */
  taken: readonly string[];
  fixedSlug?: string;
  chats?: PickChat[];
  chatsFailed: boolean;
  disabled: boolean;
  onSave?: (p: ProfileBody) => Promise<void>;
  onCancel?: () => void;
  embedded?: (p: ProfileBody | null) => void;
}) {
  const [p, setP] = useState<ProfileBody>(() => {
    if (!initial) return { name: fixedSlug ?? '', permissions: [] };
    const { id: _, slug: _s, ...rest } = initial;
    return rest;
  });
  const [since, setSince] = useState(initial?.sinceDays ? String(initial.sinceDays) : '');
  // The address name: made from the name until the owner writes one (a profile being edited keeps its own).
  const [slugTyped, setSlugTyped] = useState<string | undefined>(fixedSlug ?? initial?.slug);
  const [saving, setSaving] = useState(false);
  const set = (patch: Partial<ProfileBody>) => setP((x) => ({ ...x, ...patch }));
  const slug = slugTyped ?? (p.name.trim() ? slugFrom(p.name, taken) : '');
  const sources = useMemo(() => [...new Set((chats ?? []).map((c) => c.source).filter(Boolean))].sort(), [chats]);
  const networks = useMemo(() => [...new Set((chats ?? []).map((c) => c.network).filter(Boolean))].sort((a, b) => networkName(a).localeCompare(networkName(b))), [chats]);
  const count = chats ? chats.filter((c) => visible(p, c)).length : undefined;
  const days = since.trim() ? Number(since) : undefined;
  const daysOK = days === undefined || (Number.isInteger(days) && days >= 1 && days <= 3650);
  const slugError = !slug ? undefined : !slugOK(slug) ? s.slugInvalid : taken.includes(slug) ? s.slugTaken : undefined;
  const body = cleanBody(p, since, slug, taken);
  const bodyKey = JSON.stringify(body);

  useEffect(() => {
    embedded?.(body);
    // The body by value: a new object at each render would loop.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [bodyKey]);

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (!body || !onSave) return;
    setSaving(true);
    try {
      await onSave(body);
    } finally {
      setSaving(false);
    }
  };

  const fields = (
    <>
      <label className="mcp-field">
        <span className="mcp-label">{s.nameLabel}</span>
        <input className="mcp-input" value={p.name} maxLength={MAX_NAME} placeholder={s.namePlaceholder} autoComplete="off" data-testid="mcp-editor-name" onChange={(e) => set({ name: e.target.value })} />
      </label>
      <label className="mcp-field">
        <span className="mcp-label">{s.slugLabel}</span>
        {fixedSlug ? (
          <code className="mcp-code" data-testid="mcp-editor-address">
            {addressBase + fixedSlug}
          </code>
        ) : (
          <>
            <span className="mcp-slug">
              <span className="mcp-small mcp-slug-base">{addressBase}</span>
              <input
                className="mcp-input"
                value={slug}
                maxLength={31}
                autoComplete="off"
                autoCapitalize="none"
                spellCheck={false}
                aria-invalid={!!slugError}
                data-testid="mcp-editor-slug"
                onChange={(e) => setSlugTyped(e.target.value.toLowerCase())}
              />
            </span>
            <span className="settings-hint mcp-small">{slugError ?? s.slugHint}</span>
            {initial && slug !== initial.slug && <span className="space-banner warn">{s.slugChanged}</span>}
          </>
        )}
      </label>

      <Check label={s.allLabel} checked={!!p.all} testid="mcp-editor-all" onChange={(on) => set({ all: on })} />

      <fieldset className="mcp-fieldset" disabled={!!p.all}>
        <legend className="mcp-label">{s.filtersTitle}</legend>
        {sources.length > 0 && (
          <div className="mcp-checks" role="group" aria-label={s.connectorsLabel}>
            <span className="mcp-small">{s.connectorsLabel}</span>
            {sources.map((x) => (
              <Check key={x} label={sourceName(x)} checked={!!p.connectors?.includes(x)} testid={`mcp-editor-connector-${x}`} onChange={(on) => set({ connectors: toggle(p.connectors, x, on) })} />
            ))}
          </div>
        )}
        {networks.length > 0 && (
          <div className="mcp-checks" role="group" aria-label={s.networksLabel}>
            <span className="mcp-small">{s.networksLabel}</span>
            {networks.map((x) => (
              <Check key={x} label={networkName(x)} checked={!!p.networks?.includes(x)} onChange={(on) => set({ networks: toggle(p.networks, x, on) })} />
            ))}
          </div>
        )}
        <div className="mcp-checks" role="group" aria-label={s.typesLabel}>
          <span className="mcp-small">{s.typesLabel}</span>
          <Check label={s.single} checked={!!p.types?.includes('single')} onChange={(on) => set({ types: toggle(p.types, 'single', on) })} />
          <Check label={s.group} checked={!!p.types?.includes('group')} onChange={(on) => set({ types: toggle(p.types, 'group', on) })} />
        </div>
      </fieldset>

      {chatsFailed && <p className="space-banner warn">{s.chatsFailed}</p>}
      <ChatPicker s={s} label={s.chatsLabel} chats={chats} picked={p.chats ?? []} testid="mcp-editor-chats" onChange={(ids) => set({ chats: ids })} />
      <ChatPicker s={s} label={s.excludeLabel} chats={chats} picked={p.exclude ?? []} testid="mcp-editor-exclude" onChange={(ids) => set({ exclude: ids })} />

      <Check label={s.archivedLabel} checked={!!p.archived} onChange={(on) => set({ archived: on })} />
      <label className="mcp-field mcp-inline">
        <span className="mcp-label">{s.sinceLabel}</span>
        <input className="mcp-input mcp-days" type="number" inputMode="numeric" min={1} max={3650} value={since} placeholder={s.sincePlaceholder} aria-invalid={!daysOK} data-testid="mcp-editor-since" onChange={(e) => setSince(e.target.value)} />
      </label>

      <span className="mcp-label">{s.permissionsTitle}</span>
      <p className="settings-hint mcp-small">{s.permRead}</p>
      {PERMISSIONS.map((x: Permission) => (
        <Check key={x} label={x === 'search' ? s.permSearch : x === 'draft' ? s.permDraft : s.permSend} checked={p.permissions.includes(x)} testid={`mcp-editor-perm-${x}`} onChange={(on) => set({ permissions: toggle(p.permissions, x, on) })} />
      ))}
      {p.permissions.includes('send') && (
        <p className="space-banner warn" data-testid="mcp-send-warning">
          {s.sendWarning}
        </p>
      )}

      {count !== undefined && (
        <p className="settings-hint" data-testid="mcp-editor-count">
          {s.inView(count)}
        </p>
      )}
    </>
  );

  if (embedded)
    return (
      <div className="mcp-editor" data-testid="mcp-editor">
        {fields}
      </div>
    );
  return (
    <form className="space-card mcp-editor" data-testid="mcp-editor" onSubmit={(e) => void submit(e)}>
      <h3 className="space-h">{initial ? s.editorEdit(initial.name) : s.editorNew}</h3>
      {fields}
      <div className="mcp-actions">
        <button type="submit" className="text-btn primary" disabled={disabled || saving || !body} data-testid="mcp-editor-save">
          {saving ? s.saving : s.save}
        </button>
        <button type="button" className="text-btn" onClick={onCancel}>
          {s.cancel}
        </button>
      </div>
    </form>
  );
}

/** Chats picked by id: those picked (removable), and a search to add more. */
function ChatPicker({ s, label, chats, picked, onChange, testid }: { s: S; label: string; chats?: PickChat[]; picked: string[]; onChange: (ids: string[]) => void; testid: string }) {
  const [q, setQ] = useState('');
  const byID = useMemo(() => new Map((chats ?? []).map((c) => [c.id, c])), [chats]);
  const query = q.trim().toLowerCase();
  const found = query && chats ? chats.filter((c) => !picked.includes(c.id) && (c.title.toLowerCase().includes(query) || networkName(c.network).toLowerCase().includes(query))).slice(0, 20) : [];
  const line = (c: PickChat | undefined, id: string) => (c ? `${c.title || '?'} · ${networkName(c.network)}${c.type === 'group' ? ` · ${s.group}` : ''}` : id);
  return (
    <div className="mcp-picker" data-testid={testid}>
      <span className="mcp-label">{label}</span>
      {picked.length > 0 && (
        <ul className="mcp-picked">
          {picked.map((id) => (
            <li key={id}>
              <span className="mcp-picked-title">{line(byID.get(id), id)}</span>
              <button type="button" className="text-btn" aria-label={`${s.remove}: ${byID.get(id)?.title ?? id}`} onClick={() => onChange(picked.filter((x) => x !== id))}>
                {s.remove}
              </button>
            </li>
          ))}
        </ul>
      )}
      <input type="search" className="mcp-input" value={q} placeholder={s.search} aria-label={`${label}: ${s.search}`} data-testid={`${testid}-search`} disabled={!chats} onChange={(e) => setQ(e.target.value)} />
      {query && chats && (
        <ul className="mcp-found">
          {!found.length && <li className="settings-hint">{s.noMatch}</li>}
          {found.map((c) => (
            <li key={c.id}>
              <button
                type="button"
                className="mcp-found-btn"
                data-testid={`${testid}-add`}
                onClick={() => {
                  onChange([...picked, c.id]);
                  setQ('');
                }}
              >
                <span className="mcp-picked-title">{line(c, c.id)}</span>
                <span className="mcp-small">{s.add}</span>
              </button>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

// ── The consent page ──

/** The authorization request's parameters, read once (the page's query stays what the client sent). */
function useRequest(): Record<string, string> {
  const [q] = useState(() => Object.fromEntries(new URLSearchParams(window.location.search)));
  return q;
}

/** Who the request is for: a profile's address (that profile, fixed), an address to make a profile for, or neither. */
function consentTarget(i: ConsentInfo): 'fixed' | 'create' | 'pick' {
  return i.profile ? 'fixed' : i.newSlug ? 'create' : 'pick';
}

/** The profile select's choice that makes a new profile right there (at the generic address). */
const NEW_PROFILE = 'new';

/** The consent request's info (the list column and the right pane share the query). */
function useConsentInfo() {
  const query = useRequest();
  const key = new URLSearchParams(query).toString();
  const info = useQuery({ queryKey: keys.consent(key), queryFn: () => mcpApi.consent(query), retry: false, staleTime: Infinity });
  return { query, info };
}

/**
 * What the connection will see and do, for a profile that is fixed (or about to be made): its view, how many
 * conversations are in it now, its permissions; a strong warning when it may send or propose replies.
 */
function ConsentSummary({ p, chats, s, c }: { p: ProfileDraft; chats?: PickChat[]; s: S; c: T['mcp']['consent'] }) {
  const send = p.permissions.includes('send');
  const draft = p.permissions.includes('draft');
  return (
    <div className="mcp-field" data-testid="mcp-consent-summary">
      <span className="mcp-label">{c.summaryTitle}</span>
      <p className="settings-hint mcp-meta" data-testid="mcp-consent-view">
        {viewSummary(p, s)}
        {chats ? ` · ${s.inView(chats.filter((x) => visible(p, x)).length)}` : ''}
      </p>
      <ul className="mcp-perms" data-testid="mcp-consent-perms">
        <li>{s.permRead}</li>
        {PERMISSIONS.filter((x) => p.permissions.includes(x)).map((x) => (
          <li key={x}>{x === 'search' ? s.permSearch : x === 'draft' ? s.permDraft : s.permSend}</li>
        ))}
      </ul>
      {(send || draft) && (
        <p className="space-banner warn mcp-danger" role="alert" data-testid="mcp-consent-danger">
          {send ? c.sendDanger : c.draftDanger}
        </p>
      )}
    </div>
  );
}

/**
 * The space's list column (the page itself on a phone): who asks, the agent's name and profile, Allow or Deny. The
 * profile is picked (or, with "New profile…", made right here); or fixed when the client was given a profile's own
 * address; or, for an address no profile has yet, made right here. A profile made here comes from the Settings
 * editor (nothing in view, no permission to start with), on Allow only.
 */
export function McpList(_: SpaceListProps) {
  const t = useT();
  const c = t.mcp.consent;
  const { query, info } = useConsentInfo();
  const state = useQuery({ queryKey: keys.state, queryFn: mcpApi.state });
  const step = useStepUp();
  const [name, setName] = useState<string>();
  const [profileID, setProfileID] = useState('');
  // At the generic address: a new profile made here, chosen in the select (the only choice while there is none).
  const making = !!info.data && !!state.data && consentTarget(info.data) === 'pick' && (profileID === NEW_PROFILE || !state.data.profiles.length);
  // The chats: for a new profile's editor, and the fixed profile's count.
  const chats = useQuery({ queryKey: keys.chats, queryFn: mcpApi.chats, staleTime: 60_000, enabled: !!(info.data?.newSlug || info.data?.profile || making) });
  const [draft, setDraft] = useState<ProfileBody | null>(null);
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState<string>();

  const answer = async (allow: boolean) => {
    setNote(undefined);
    setBusy(true);
    try {
      const profiles = state.data?.profiles ?? [];
      const i = info.data;
      const target = i ? consentTarget(i) : 'pick';
      const r = await mcpApi.answer({
        query,
        name: (name ?? i?.clientName ?? '').trim(),
        profileID: target === 'fixed' ? i!.profile!.id : target === 'create' || making ? '' : profileID || profiles[0]?.id || '',
        allow,
        ...(allow && (target === 'create' || making) && draft ? { profile: draft } : {}),
      });
      window.location.assign(r.redirect);
    } catch (err) {
      if (isStepUpError(err)) void step.reload();
      if (making && err instanceof HttpError && err.code === 'slug_taken') {
        // Another profile took this address name meanwhile: the editor says so once the profiles are read again.
        await state.refetch();
        setNote(c.slugTakenNew);
        setBusy(false);
        return;
      }
      if (err instanceof HttpError && (err.code === 'profile_changed' || err.code === 'slug_taken')) {
        // The address moved to another profile (or to none, or one was made for it) since the page loaded: show what
        // it is now, and ask again.
        setDraft(null);
        await Promise.all([info.refetch(), state.refetch()]);
      }
      setNote(errorText(c.error, err));
      setBusy(false);
    }
  };

  const body = () => {
    if (info.isError) return <p className="space-banner warn" data-testid="mcp-consent-error">{errorText(c.error, info.error)}</p>;
    if (!info.data || !state.data || !step.state) return <div className="space-skeleton" aria-hidden="true"><div className="skeleton-line" /><div className="skeleton-line short" /></div>;
    const i = info.data;
    const profiles = state.data.profiles;
    const locked = stepUpLocked(step.state);
    const target = consentTarget(i);
    // The fixed profile's rules (the state has them; the consent info only names it).
    const fixed = i.profile ? profiles.find((p) => p.id === i.profile!.id) : undefined;
    return (
      <>
        <section className="space-card" aria-labelledby="mcp-consent-h">
          <h2 className="space-h" id="mcp-consent-h">
            {c.asks}
          </h2>
          <p className="mcp-client" data-testid="mcp-consent-client">
            {i.clientName}
          </p>
          <p className="settings-hint mcp-small">{c.untrusted}</p>
          <p className="settings-hint" data-testid="mcp-consent-host">
            {c.returnsTo(i.redirectHost)} {i.local ? c.local : i.app ? c.app : ''}
          </p>
          {!i.local && <p className="space-banner warn" data-testid="mcp-consent-warn">{i.app ? c.appRemote : c.remote}</p>}
        </section>
        <form
          className="space-card mcp-consent-form"
          onSubmit={(e) => {
            e.preventDefault();
            void answer(true);
          }}
        >
          <label className="mcp-field">
            <span className="mcp-label">{c.nameLabel}</span>
            <input className="mcp-input" value={name ?? i.clientName} maxLength={MAX_NAME} autoComplete="off" data-testid="mcp-consent-name" onChange={(e) => setName(e.target.value)} />
          </label>
          {target === 'fixed' && (
            <div className="mcp-field" data-testid="mcp-consent-fixed">
              <span className="mcp-label">{c.profileLabel}</span>
              <p className="mcp-client" data-testid="mcp-consent-fixed-name">
                {i.profile!.name}
              </p>
              <p className="settings-hint mcp-small">{c.fixedHint}</p>
              <code className="mcp-code">{i.address}</code>
            </div>
          )}
          {target === 'fixed' && fixed && <ConsentSummary p={fixed} chats={chats.data?.chats} s={t.mcp.settings} c={c} />}
          {target === 'create' && (
            <div className="mcp-field" data-testid="mcp-consent-create">
              <span className="mcp-label">{c.createTitle}</span>
              <p className="settings-hint">{c.createHint(i.newSlug!)}</p>
              <ProfileEditor
                s={t.mcp.settings}
                addressBase={state.data.addressBase}
                taken={profiles.map((p) => p.slug)}
                fixedSlug={i.newSlug}
                chats={chats.data?.chats}
                chatsFailed={chats.isError}
                disabled={busy}
                embedded={setDraft}
              />
            </div>
          )}
          {target === 'create' && draft && <ConsentSummary p={draft} chats={chats.data?.chats} s={t.mcp.settings} c={c} />}
          {target !== 'pick' && (
            <p className="settings-hint mcp-small" data-testid="mcp-consent-bound">
              {c.hintBound}
            </p>
          )}
          {target === 'pick' && (
            <label className="mcp-field">
              <span className="mcp-label">{c.profileLabel}</span>
              <select className="mcp-input" value={making ? NEW_PROFILE : profileID || profiles[0]!.id} data-testid="mcp-consent-profile" onChange={(e) => setProfileID(e.target.value)}>
                {profiles.map((p) => (
                  <option key={p.id} value={p.id}>
                    {p.name}
                  </option>
                ))}
                <option value={NEW_PROFILE}>{c.newProfile}</option>
              </select>
            </label>
          )}
          {making && (
            <div className="mcp-field" data-testid="mcp-consent-new">
              <span className="mcp-label">{c.newTitle}</span>
              <p className="settings-hint">{c.newHint}</p>
              <ProfileEditor
                s={t.mcp.settings}
                addressBase={state.data.addressBase}
                taken={profiles.map((p) => p.slug)}
                chats={chats.data?.chats}
                chatsFailed={chats.isError}
                disabled={busy}
                embedded={setDraft}
              />
            </div>
          )}
          {making && draft && <ConsentSummary p={draft} chats={chats.data?.chats} s={t.mcp.settings} c={c} />}
          {locked && <StepUpBox methods={step.state.methods} onDone={step.reload} testid="mcp-consent-stepup" />}
          <div className="mcp-actions">
            <button type="submit" className="text-btn primary" disabled={busy || locked || ((target === 'create' || making) && !draft)} data-testid="mcp-consent-allow">
              {busy ? c.working : target === 'create' || making ? c.createAllow : c.allow}
            </button>
            <button type="button" className="text-btn" disabled={busy} data-testid="mcp-consent-deny" onClick={() => void answer(false)}>
              {c.deny}
            </button>
          </div>
        </form>
        {note && (
          <p className="settings-note" role="status" data-testid="mcp-consent-note">
            {note}
          </p>
        )}
      </>
    );
  };

  return (
    <>
      <header className="list-header">
        <span className="list-title">{c.title}</span>
      </header>
      <div className="space-scroll mcp-consent" data-testid="mcp-consent">
        {body()}
      </div>
    </>
  );
}

/** The right pane (wide screens): what the answer means. */
export function McpMain(_: SpaceMainProps) {
  const t = useT();
  const { info } = useConsentInfo();
  const bound = !!info.data && consentTarget(info.data) !== 'pick';
  return (
    <div className="conversation space-main" data-testid="mcp-main">
      <header className="conv-header">
        <div className="conv-title">
          <span className="conv-name">{t.mcp.consent.title}</span>
        </div>
      </header>
      <div className="space-board narrow">
        <p className="space-note" data-testid="mcp-main-hint">
          {bound ? t.mcp.consent.hintBound : t.mcp.consent.hint}
        </p>
      </div>
    </div>
  );
}
