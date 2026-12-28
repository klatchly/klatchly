# MCP for agents (the `mcp` package)

The `mcp` package lets AI agents (Claude, ChatGPT, Cursor, Claude Code, Hermes Agent and other MCP clients) read
your conversations, and optionally write in them, over the [Model Context Protocol](https://modelcontextprotocol.io).
Each agent gets **its own view**: a *profile* says which conversations it sees and what it may do there, and the
Klatchly server enforces it on every request (never through an instruction given to the model).

It is **not built in by default**: it opens your chats to software outside Klatchly. Read
[Security](#security) before you turn it on.

## Turning it on

Add `mcp` to the package list in `.env`, then rebuild Klatchly:

```sh
# .env: the default list plus mcp
KLATCHLY_PACKAGES=beeper,accounts,llm,writing,agents,transcribe,mcp
```

```sh
docker compose up -d --build --no-deps klatchly
```

The package needs no other variable: it gives out addresses under `KLATCHLY_ORIGIN`. Its page is
**Settings → Agents (MCP)**. Its files live in Klatchly's data volume (`data/mcp.json`, `data/mcp-drafts.json`,
`data/mcp-sent.json`, mode 0600): back them up with the rest of the volume.

## Profiles

A profile is a view of your conversations, plus permissions:

- **What it sees**: all conversations of every connector, or only those that match the filters you tick
  (connectors, networks, one-to-one or group), plus conversations added one by one, minus conversations excluded one
  by one. Optionally archived chats, and a reading window (only the last *n* days). A profile with nothing ticked sees
  nothing.
- **What it may do**: read (always), **search**, **propose replies** (drafts you open in the composer and send
  yourself, with a push notification), **send** (which also lets it edit and delete the messages it sent itself).
- **Its own address**: `KLATCHLY_ORIGIN/api/public/mcp/<slug>`. A connector added with that address only ever gets
  that profile, so one app can hold several Klatchly connectors, each with its own rules.

The editor shows how many conversations the profile sees right now. Creating or changing a profile, creating a token
and authorizing an app ask for a recent sign-in or a passkey confirmation.

## Connecting an agent

Two ways in. Both are listed in Settings → Agents (MCP), with the addresses to copy.

- **OAuth 2.1** (claude.ai, the Claude desktop app, ChatGPT and other recent clients): add a custom connector with
  the profile's own address (or the generic address `KLATCHLY_ORIGIN/api/public/mcp/v1`). The client registers
  itself (RFC 7591, public clients, PKCE S256 required) and sends you to Klatchly's consent page, where you sign in
  with your passkey, name the agent and confirm (or choose, on the generic address) its profile. You can also create
  the profile right there. Access tokens last 1 hour, refresh tokens 30 days (rotated on every use).
- **A token** (Claude Code, Cursor, Hermes Agent and other tools that take a header): create one in Settings, bound
  to a profile. It is shown once (`kmcp_…`) and stored only as a hash. Give it as `Authorization: Bearer <token>` with
  the profile's own address. Settings shows the matching `claude mcp add` command.

Every connection and token is listed in Settings, where you change the profile of a connection made through the
generic address, or revoke it at once. A connection made through a profile's own address keeps that profile: edit the
profile to change what it sees.

## Tools

The MCP endpoint speaks Streamable HTTP with JSON responses (no SSE), protocol versions `2025-06-18`,
`2025-03-26` and `2024-11-05`. The tools listed depend on the profile's permissions:

| Tool | Permission | What it does |
|---|---|---|
| `list_chats` | read | The conversations in view, newest first; with `query`, also contacts the connectors find that have no conversation yet. |
| `get_chat` | read | One conversation's details, including what its network displays (formatting). |
| `read_messages` | read | Messages of a conversation in view, with their ids and a description of their attachments. |
| `get_media` | read | A picture of a message (JPEG, PNG, WebP or GIF, up to 5 MB). |
| `search_messages` | search | Search the conversations in view. |
| `draft_reply` | propose replies | A reply for you to open in the composer, review and send. Never sent by itself. |
| `send_message` | send | Send a message in Markdown, shaped for the chat's network. |
| `edit_message`, `delete_message` | send | Only for a message this same connection sent with `send_message`. |

A conversation outside the profile's view answers exactly like an unknown one. Reading over MCP never sends a read
receipt.

## Security

- **Prompt injection is the main risk.** The messages an agent reads are written by other people and can contain
  instructions. Klatchly tells the agent to treat them as data, but a model can still be fooled: give **send** only
  to agents and profiles you trust with it, and prefer **propose replies**, where you send yourself.
- Narrow profiles. An agent sees only its profile's conversations, enforced by the server: start from nothing and add
  what the agent needs.
- Limits per agent: 120 calls, 10 sends, 10 edits or deletions, 20 drafts and 30 pictures a minute.
- The log keeps the agent, the tool, a 6-character prefix of the chat id and the text's length, never the text.
  Settings shows the recent activity (in memory, lost on restart).
- What a connection sent is remembered only as ids and a hash of the text (50 sends per connection, 7 days), so that
  it can edit or delete its own messages and nothing else; forgotten when the connection is revoked.
- OAuth client registration is open to anyone, as the protocol requires, but bounded: at most 50 clients, 10
  registrations an hour per address, and a client that never connects is forgotten after a day. Redirect URIs must be
  https, loopback http, or an app scheme; schemes that open a browser are refused.

### Behind a reverse proxy

The MCP and OAuth routes (`/api/public/mcp/…`, `/.well-known/oauth-protected-resource…`,
`/.well-known/oauth-authorization-server…`) must reach Klatchly unauthenticated: the package authenticates them
itself. If something in front of Klatchly (Cloudflare Access, a VPN-only rule, an IP allow-list) blocks them, remote
clients such as claude.ai cannot connect.

MCP clients start OAuth on a 401 and some retry in a loop. Klatchly answers at most 3 401s a minute per client
address, then 429 with `Retry-After`: a ban rule on bursts of 401s in your proxy or intrusion-prevention tool (for
example more than 5 in 10 seconds) is not triggered by a well-behaved client.

## See also

- [extension-api.md](extension-api.md): the core APIs the package uses (`ServerSpace.publicRoutes`,
  `ServerSpace.oauth`, `ChatReader`, `ChatSender.edit` / `deleteMessage`).
- [self-hosting.md](self-hosting.md): `KLATCHLY_PACKAGES` and rebuilding.
