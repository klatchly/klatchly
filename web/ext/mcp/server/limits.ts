import { RateLimiter } from '#core/sdk.js';

// The package's rate limits, in one place (fixed windows, in memory: a restart starts afresh).
//
// 401s are rationed per address: a reverse proxy or intrusion-prevention tool in front may ban an address on a burst
// of 401s (for example CrowdSec's http-generic-401-bf: more than 5 POSTs answered 401 within 10 s), and an MCP client
// that lost its token may retry in a loop. A 401 (with the header that starts OAuth discovery) is answered at most
// `unauthorized` times a minute per address, a 429 after that: a client that keeps failing slows down instead of
// getting the user's own address banned.

function make() {
  return {
    /**
     * 401 answers per client address (3 a minute: well under such a rule's 5 in 10 s). Per address only: a cap in all
     * would let many addresses use it up and deny OAuth discovery to everyone else.
     */
    unauthorized: new RateLimiter(60_000, 3, Number.MAX_SAFE_INTEGER),
    /** Client registrations per network (an IPv6 /64, see networkKey; RFC 7591: open to anyone). */
    register: new RateLimiter(60 * 60 * 1000, 10, 50),
    /** Token endpoint calls per address (codes, refreshes). */
    token: new RateLimiter(60_000, 20, 200),
    /** Revocations per address. */
    revoke: new RateLimiter(60_000, 20, 200),
    /** MCP calls per agent (a token or a connection): an agent reading, never a flood. */
    calls: new RateLimiter(60_000, 120, 2000),
    /** Messages sent per agent: a person's pace. */
    sends: new RateLimiter(60_000, 10, 60),
    /** Edits and deletions per agent (of its own sends): a person fixing a slip, never a flood. */
    changes: new RateLimiter(60_000, 10, 60),
    /** Pictures shown per agent (get_media: up to 5 MB each, read from the chat's source). */
    media: new RateLimiter(60_000, 30, 300),
    /** Drafts kept per agent. */
    drafts: new RateLimiter(60_000, 20, 120),
    /** Tokens made per address (Settings). */
    create: new RateLimiter(10 * 60 * 1000, 10, 30),
  };
}

export let limits = make();

/**
 * The key a per-address limit counts under: an IPv4 address as is, an IPv6 address by its /64 (one host usually holds
 * a whole /64, so per address it could rotate through billions of keys).
 */
export function networkKey(ip: string): string {
  const bare = ip.replace(/^\[|\]$/g, '').replace(/%.*$/, '');
  // An IPv6 address (hex groups, '::', maybe an IPv4 tail); anything else counts as given.
  if (!bare.includes(':') || !/^[0-9a-f:.]+$/i.test(bare) || (bare.match(/::/g) ?? []).length > 1) return ip;
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(bare);
  if (mapped) return mapped[1]!;
  const [head = '', tail = ''] = bare.toLowerCase().split('::');
  const h = head ? head.split(':') : [];
  const t = bare.includes('::') ? (tail ? tail.split(':') : []) : [];
  // An embedded IPv4 tail counts as two groups; only the first four groups matter here.
  const tailGroups = t.flatMap((g) => (g.includes('.') ? ['0', '0'] : [g]));
  const groups = bare.includes('::') ? [...h, ...Array(Math.max(0, 8 - h.length - tailGroups.length)).fill('0'), ...tailGroups] : h;
  return `${groups.slice(0, 4).map((g) => g.replace(/^0+(?=.)/, '')).join(':')}::/64`;
}

/** Tests: every window afresh. */
export function resetLimits(): void {
  limits = make();
}
