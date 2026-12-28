# Klatchly extension API: reference and changelog

The extension API is what packages build on. Its version is `EXTENSION_API` in `web/server/extension.ts`
(**2.21.0** today). It covers:

- `web/server/sdk.ts`, imported by a package's server code as `#core/sdk.js` (section 3);
- `web/client/src/sdk.ts`, imported by a package's client code (section 4; since 1.15);
- the module contracts: `web/server/extension.ts`, `web/server/registry.ts`, `web/server/connector.ts`,
  `web/server/agentruntime.ts` (since 1.17, through the sdk), `web/client/src/extension.ts`, and every declaration
  of the core they refer to.

`web/test/contract.test.ts` keeps a fingerprint of all of it in `web/test/contract.json`: an addition needs a minor
bump, a removal or a changed signature a major bump, or `npm test` fails. How to write a package:
[extensions.md](extensions.md). This page is the reference; the source files' doc comments are the full
contract.

## 1. Changelog

Every 1.x version added to the one before, so a package written for `^1.N` worked with any later 1.x. 2.0.0 is the
one exception so far: the field `beep` was renamed `klatchly` with the app (no version has both); a package moves by
renaming the field and asking for `^2.0`. Otherwise the rule stands: additions bump the minor.

| Version | Klatchly | What it added |
|---|---|---|
| 2.21.0 | 0.49.0 | **Changing a package's sends.** Server: **`ChatSender.edit(chatID, messageID, text)`** and **`ChatSender.deleteMessage(chatID, messageID)`**: one of the user's own messages (its stored id) edited, or deleted for everyone, through the chat's connector (`ConnectorShape.edit` / `deleteMessage`), as the composer's message menu does; logged with the package id, the connector id and the text's length, never the text or the chat. Every refusal is a `ConnectorError`: 400 `bad_request` (ids, text as `send`'s), 404 `not_found` (no connector of it on, or the package off), 409 `unsupported` (its connector has no edit or delete), 409 `forbidden_message` (not the user's own), else the source's failure as its connector maps it (status and code). Which messages a package may change is its own decision. First user: the mcp package 1.5.0 (`edit_message`, `delete_message`: only what the same connection sent), asking `^2.21`. |
| 2.20.0 | 0.48.0 | **Threads.** Server, all optional, in the canonical model (`server/connector.ts`, so also `client/src/types.ts`): **`Message.threadRootID`** (a reply in the thread rooted at that message of the same chat), **`Message.alsoInChannel`** (a thread reply also posted in the main timeline, when the source tells), **`Message.threadSummary`** (**`ThreadSummary`**: `count`, `lastReplyAt`, `participants` `{id, name?, isSelf?}` latest first, at most 5, `unread?`), added by the core only; **`Chat.threads`** (the chat has threads); **`Outgoing.threadRootID`** (a send into a thread); **`ConnectorShape.threads`** (**`ThreadSupport`**: `replies?(chatID, rootID)` → **`ThreadPage`** `{root, items, complete}`). The core (`server/threads.ts`) keeps in memory the replies it serves or its feeds carry and adds each root's summary to the pages and single messages it serves; `GET /api/chats/:id/threads/:rootID/messages` reads a thread (the connector's `replies`, else the chat's pages read back from the newest until the root: at most 40 pages and 2000 messages, `complete: false` beyond); `POST /api/chats/:id/messages` takes `threadRootID` (409 `unsupported` for a connector without `threads`). Clients take the replies (`threadRootID` without `alsoInChannel`) out of a chat's main timeline when `Chat.threads`, show a summary under each root and a thread panel with its own composer; a client that ignores the fields shows every message as before. First user: the beeper package 1.6.0 (Slack's chats, and any whose network has threads but no replies), asking `^2.20`. |
| 2.19.0 | 0.48.0 | **The back of a bubble.** Client, optional on `AugmentationUI.message`: **`flip`** (`MessageFlip`: `useFlip(chatID, m)` → `{ flipped, busy? }`, a hook on the launch path; `toggle(chatID, m)` → whether this message has a back; `Back`, the back face's content, a chunk). A double-click (a double-tap on a touch screen) on a bubble with text turns it over to what the augmentation puts behind it, and again back; the core draws the card: a 3D turn around the vertical axis (a cross-fade under reduced motion), the size going smoothly from one face to the other (no jump in the list), the face turned away hidden from assistive technologies, the front swaying a little while `busy`. Only the first augmentation of the build with a `flip` gets the gesture; with one, the double-click no longer gives the quick reaction (still in the menu); a build without one keeps it. Each `.msg` carries its sender's colours as the CSS variables **`--bubble-fill`** (the bubble's fill) and **`--bubble-line`** (a line, at least 3:1 against the page): ours blue, a group member their tone, the other person of a one-to-one chat grey; for a back drawn as a half tint (`color-mix(in srgb, var(--bubble-fill) 50%, var(--bg))`) with an outline: the hue keeps saying who wrote it, the half tint and the line say it is not the message itself. First user: the writing package 1.5.0 (a message's translation), asking `^2.19`. |
| 2.18.0 | 0.48.0 | **Taking up a conversation after a lost turn.** Server, all optional: capability **`AgentRuntimeFeatures.recover`** and **`RuntimeConversations.recover(agent, id)`**: a conversation the runtime refuses every new turn of, because it lost one mid-way (it restarted while the turn ran), gets that turn given up (never replayed) and the turns refused meanwhile dropped, so that the next one runs; resolves to `'recovered'`, or `'not_needed'` when no lost turn was found; 404 when there is no such conversation. A runtime that declares nothing is unchanged. First users: the hermes package 2.6.0 (private: Hermes Agent's runtime) and the agents package 3.7.0 (`POST /api/agents/sessions/:id/recover`, "Continue here" under a blocked conversation), both asking `^2.18`. |
| 2.17.0 | 0.46.0 | **Voice notes a network takes in its own format.** Client, a clarification of **`ConnectorTraits.voiceNotes: false`**: a recording goes to its chats only as a voice note their capabilities take (`org.matrix.msc3245.voice`), never as an audio file; none, or none the browser can record: no voice button (as in 2.16 for a connector whose chats declare no voice notes). The core now records in the chat's own format when only that makes a voice note it takes: AAC in MP4 (`audio/mp4; codecs=mp4a.40.2`, asked for by name, as a plain `audio/mp4` may be Opus), where the browser can (Safari; Chrome with a system AAC encoder); other networks record as before. First user: the zalo package 1.6.0 (private), asking `^2.17`. |
| 2.16.0 | 0.45.0 | **A network without voice notes.** Client, optional on `ConnectorTraits` (so on `ConnectorUI`): **`voiceNotes: false`**: its chats get no voice button, whatever files their capabilities take (its network's voice notes are not files it can send: a recording would only go as an audio file). Absent: as the capabilities say. First user: the zalo package 1.5.0 (private), asking `^2.16`. |
| 2.15.0 | 0.44.0 | **A connector's own way to save an edit.** Client, optional on `ConnectorUI`: **`messageEdit.save(edit)`**, for a network whose edit is not a text replaced in place. The core still says when Edit shows (the chat's capabilities `edit`, `editMaxAge`) and runs the editor; on save it closes it and hands the connector a **`ConnectorMessageEdit`** (`chatID`, `message` as it was, `text`, `submit()` the server's edit (`PUT /api/chats/:id/messages/:mid`, the connector's `ConnectorShape.edit`), `patch(change)` how the message shows until the conversation is read again (`text`, `isDeleted`, `editedTimestamp`), `refresh(delayMs?)`, `fill(text)` the composer's field, `notify(message)` the toast) instead of its own save. A connector that declares nothing is unchanged. First user: the zalo package 1.4.0 (private), asking `^2.15`. |
| 2.14.0 | 0.43.0 | **Archiving a conversation.** Server, all optional: capability **`AgentRuntimeFeatures.archive`** and **`RuntimeConversations.archive(agent, id)`**: one of the consumer's conversations (never one of `listOther`) is kept by the runtime but no longer listed (`get` may still find it, then with **`RuntimeConversation.archived: true`**, whether it was archived through the consumer or in the runtime's own interface); 404 when there is none. A runtime that declares nothing is unchanged. First users: the hermes package 2.5.0 (private) and the agents package 3.6.0 (several conversations selected in the Agents space, archived or deleted at once: `POST /api/agents/sessions/bulk`), both asking `^2.14`. |
| 2.13.0 | 0.42.0 | **Questions a run asks.** Server, all optional: capability **`AgentRuntimeFeatures.clarify`**; **`RunClarify`** (`id`, `question` in Markdown, `choices`: **`RunClarifyChoice`** `{label, recommended?}`, `multiSelect`, `timeoutS?`), told apart from the run's events by **`RuntimeRun.onClarify(handler)`** (**`RunClarifyEvent`**: `{type: 'clarify', clarify}` a question asked, `{type: 'clarified', id}` one that no longer waits: answered here or elsewhere, skipped, expired), because a run waiting for an answer has a silent stream; answered by **`RuntimeRun.clarify(id, answer)`** (**`RunClarifyAnswer`**: `{choices}` offered labels, exactly one unless multi-select; `{text}`; `{skip: true}`; 409 when it no longer waits). **`CLARIFY_LIMITS`** (a value of the sdk): question 4000 characters, 4 choices of 500, a written answer 2000. A runtime that declares nothing, and a consumer that never sets `onClarify`, are unchanged. First users: the hermes package 2.4.0 (private: Hermes Agent's `clarify` tool) and the agents package 3.5.0 (a card in the conversation, a push, `POST /api/agents/runs/:key/clarify`), both asking `^2.13`. |
| 2.12.0 | 0.41.0 | **What an agent posts: a priority, buttons, files; a silent notification.** Server, all optional on **`InboundMessage`**: **`priority`** (**`InboundPriority`**: `'urgent'`, a notification with sound; `'normal'`, a silent one where the device allows it; `'quiet'`, none, unread only; absent: as before), **`actions`** (**`InboundAction`** `{label, reply}`: buttons under the message, a tap sends `reply` as the user's own message, once) and **`attachments`** (**`InboundAttachment`** `{name, mime, data}`, decoded bytes); **`text`** may be empty when attachments come with it. **`INBOUND_LIMITS`** (a value of the sdk, the first of `agentruntime.ts`): the bounds both sides check (text 20 000 characters; 4 actions, label 24, reply 200; 3 attachments, 5 MB decoded in all, name 120; types PNG, JPEG, WebP, GIF, PDF). **`Payload.silent`** (`server/push.ts`): the notification is shown without sound or vibration (the declarative `notification.silent`, and `client/public/push-sw.js` passes it to `showNotification`, with no `renotify` then). A runtime that sets none of the new fields, and a consumer that ignores them, are unchanged. First users: the hermes package 2.3.0 (private) and the agents package 3.3.0 (shows and keeps them), both asking `^2.12`. |
| 2.11.0 | 0.40.1 | **Finding chats that the chat list does not hold.** Server: **`ChatSources.searchChats(query, limit)`**: every connector that is on is asked its own chat search (`searchChats` with the text, at most `limit`, 1 to 50, each), the chats checked as `chats()` returns them (no content); one that fails is left out (`ok` false), all failing throws; logged with the package and the count only. It finds what a connector's search finds beyond its chat list, such as a contact with no conversation yet (a connector that keeps a directory of the account's friends and groups). First user: the mcp package (its chat listing with a query lists those contacts after the chats, under the agent's rules, and lets the agent open and write to them for 30 minutes), asking `^2.11`. |
| 2.10.0 | 0.40.0 | **A message's id and what its attachments are.** Server: **`ReadMessage.id`** (optional: the message's id, for `readImage` / `readAudio` on it) and **`ReadMessage.media`** (optional, named so because `EventMessage.attachments` is already a count: its attachments described, at most **`READ_MEDIA_MAX`** (20), absent when it has none): each a **`ReadAttachment`** (`index`, its place for `readImage` / `readAudio`; `type`: `'image'`, `'video'`, `'audio'`, `'sticker'` or `'file'`, from the connector's kind, else its declared type; `mimeType?`, `fileName?`, `size?` (bytes), `width?`, `height?`, `duration?` (seconds), `isGif?`, `isVoiceNote?`). What an attachment is, never where it is: no URL, no source id. Filled by the reader (`readMessage`, `recentMessages`, `readRange`, `searchMessages` hits) and, through `EventMessage`, in the event stream (its `attachments` count stays). Sdk export **`READ_IMAGE_MAX`** (8 MB, the cap of `readImage`). A package that ignores the new fields is unchanged. First user: the mcp package (messages read or found carry their id and attachments, and a picture can be shown to the agent), asking `^2.10`. |
| 2.9.0 | unreleased (after 0.36.2) | **Whether anyone is looking.** Server sdk: **`browserPresence()`** (**`BrowserPresence`**: `open`, the browser sockets open; `visible`, how many of them last reported a visible window) and **`onBrowserPresence(f)`** (called when those counts change; returns the unsubscribe). Counts only, never a session or a chat. For a package that spends something on every check of its source: first user, the lark package 0.3.0 (Lark's monthly call quota: it polls while a window is visible, seldom otherwise), asking `^2.9`. |
| 2.8.0 | unreleased (after 0.35.0) | **A login checking whether it went through.** Server: **`LoginSession.verifying`** (optional): the connector lost its source mid-step (a dropped connection, a restart) and checks whether the sign-in went through; the session stays under way (a waiting status, no step) and ends `complete` or `failed`. `ChatSources` passes it on only while the status is a waiting one. First users: the beeper package 1.5.0 (a wait or a form's submit that meets a lost connection or a 502/503/504 checks the login session, then the bridge's accounts, for up to 90 s; beeper-server 4.3.284 restarts right after a local bridge's login) and the accounts package 1.5.0 ("Checking the connection…"), both asking `^2.8`. |
| 2.7.0 | unreleased (after 0.34.0) | **Connecting accounts step by step.** Server: **`ConnectorShape.login`** (optional, **`LoginSupport`**: `targets()`, `start({ target?, accountID?, flowID? })`, `state(id)`, `submit(id, stepID, fields)`, `cancel(id)`), modelled on the Desktop API's bridge login sessions: **`LoginTarget`** (`id`, `name`, `network?`, `provider?`, `accountIDs?`, `lostAccountIDs?`: accounts it carried that its source no longer lists, which an accounts page shows as missing, `available`, `hint?` by language, `codeLifetime?`), **`LoginSession`** (`id`, `target`, **`LoginStatus`** `waiting_for_input` / `waiting_for_display` / `waiting_for_cookies` / `complete` / `cancelled` / `failed`, `step?`, `accountID?`, `error?` with a code), **`LoginStep`** (`user_input` with **`LoginField`**s, `display_and_wait` with a **`LoginDisplay`** `qr` / `code` / `emoji` / `nothing`, `cookies`: not done from Klatchly, `complete`). `start` and `submit` answer as soon as there is a step to show; a long wait on the other side is the connector's own, the caller polls `state`; one session per target, the connector drops sessions left alone. `accountID` names an account to reconnect, listed or remembered (one no longer listed gets a new login on the same target). **`ChatSources`** gains `loginTargets()` (**`SourceLoginTarget`**: a target with its connector's id), `startLogin`, `loginState`, `submitLogin` and `cancelLogin`, every answer checked (known statuses and steps, bounded strings, a QR payload of at most 4096 characters, at most 10 fields of 1000 characters), logged with the package, connector, status and step type only (never a payload or an id); `SourceInfo.login` says a connector has one, and `SourceAccount.bridge.id` gives an account's bridge. First users: the beeper package 1.4.0 (bridge login sessions; never `GET …/login-flows`) and the accounts package 1.4.0 (Reconnect, missing cards fed by `lostAccountIDs`, and "Add a network…" in Settings → Networks), both asking `^2.7`. |
| 2.6.0 | unreleased (after 0.33.0) | **Private files and secret files, the one way.** Server sdk additions: **`readPrivateJson(name, parse?, opts?)`** (a JSON file of the data volume: undefined when it does not exist, `parse` checks and shapes what was read, a **`PrivateFileError`** when it exists but cannot be read, is too large or is not JSON), **`writePrivateJson(name, value, opts?)`** (the whole value, refused with `too_large` before anything is written when it is over the cap the reader applies, so that a package never writes a file it would refuse to read; `opts.maxBytes`, default 16 MB, the same on both sides, for a store that can grow past it: **`PrivateFileOptions`**; mode 0600 whatever the umask, into a new temporary file that is synced then renamed over the old one: never a partial file, an older writer's `<name>.tmp` removed first; writes of one file never interleave in the process), **`removePrivate(name)`**, **`readSecretFile(path, opts?)`** (a `*_FILE` secret, trimmed, at most 64 KB by default; `PrivateFileError` `missing`, `unreadable`, `too_large` or `empty`, naming the path, never the content), **`PrivateFileError`** (`file`, `problem`) and **`PrivateFileProblem`**. Names are `dataPath`'s. Nothing is logged; no encryption at rest (section 7). The core's own writers of the Beeper token records (`writeTokenRecord`, `writeIdentity`), the VAPID keys and the OIDC client secret use them, with the same paths and the same JSON. The rules for every package: section 7. First users, each asking `^2.6` (patch releases, files and formats unchanged: nothing to reconnect): lark 0.2.1, beeper 1.3.1, mcp 1.2.1, share 1.0.1, llm 1.2.1, transcribe 1.0.1, hermes 2.2.1, deck 1.2.1 and the example 1.0.1. The boundary test counts these calls as file access (`files`). |
| 2.5.0 | unreleased (after 0.32.1) | **Chat flags kept by the core; a connector's setup on the Networks page.** Server: **`ConnectorShape.localFlags`** (optional, **`LocalFlag`**: `isPinned`, `isMuted`, `isArchived`, `isLowPriority`): the flags its network does not keep, which the core keeps for its chats in the data volume (`chatflags.json`, chat ids and `true` flags only). The registry uses such a connector through the core's overlay (`server/localflags.ts`): its chats carry these flags in the lists, the searches' chats, one chat, `unreadChats` (badge, an accounts page's figures) and its feed's chat upserts (browsers, badge, notifications; not a per-browser `openLive` feed); an archived or low-priority chat leaves `GET /api/chats`; an inbox search that depends on them is answered from `unreadChats` (with a text: its `searchChats` without the inbox), filtered; `PATCH /api/chats/:id` and `/archive` keep them (its own `update` / `archive` get only the other flags; `capabilities.flags` gains the local ones); "mark all read" in the low-priority inbox reads its low-priority chats (chat by chat, quietly where discreet reading says so, when it has `receipts`). Its client declares `ConnectorTraits.lowPriority` to offer the inbox. The registry refuses an unknown flag. Client: **`ConnectorUI.setup`** (optional, `{ Panel }`: a lazy component without props): a connector's own setup (credentials, sign-in, options) shown by an accounts page instead of a Settings entry of its own (nothing else shows it: a connector whose only setup UI is this one declares `requires: { accounts: '^1.3' }`, so that turning the accounts package off turns it off too, rather than leaving it on with no way to be set up; the accounts package's public entry `ext/accounts/api.ts` gives the types of its pages' addresses, `NetworksSettingsPath` and `AccountPagePath`); **`ConnectorSetup`** and the client sdk's **`useConnectorSetups()`** (the setups of the connectors that are on, each with its connector's id, name and mark). The accounts package 1.3.0 (asks `^2.5`) shows a setup on the page of the connector's account in Settings → Networks, a button to it on the account's card while it is not connected, and a "Not connected" card of its own (the setup opening in place) while the connector lists no account. First users: the lark package 0.2.0 (all four flags, its setup on the Networks page, requires accounts `^1.3`) and the zalo package 1.1.0 (low priority), both asking `^2.5`. |
| 2.4.0 | unreleased (after 0.30.2) | **A package's banner; signing beeper-server in, step by step.** Client: **`ClientPackage.Banner`** (optional, on the launch path): a component the shell draws over the chat list (under its header) while the package is on, for a state the user must act on outside a chat; it renders null when there is nothing to say, a failure stays its own (an error boundary per package). **`ClientPackage.useCoveredSources`** (optional, with `Banner`): a hook (called on every render, with whether its package is on) giving the connectors whose unavailability the banner explains now; the core's notice over the chat list (`unavailable` sources, 2.3.0) leaves them out, so the two never say the same thing twice (a conversation's own notice stays). Server sdk: the steps of the CLI's `beeper signin` for a package's in-app sign-in, **`setupClient(upstream, opts?)`** (`SetupClient`: one JSON call to the setup routes, `SetupReply`), **`checkNeedsLogin`**, **`startSignIn`**, **`requestCode`**, **`submitCode`** (`CodeOutcome`: the token once, or a refusal), **`stateWith`**, **`isEmail`**, **`maskEmail`**, **`SignInError`** (with a machine-readable `code`), and the data token's files and record: **`BEEPER_DATA_TOKEN`**, **`BEEPER_PENDING_TOKEN`**, **`TokenRecord`**, **`writeTokenRecord`** (a temporary 0600 file renamed over it), **`parseTokenRecord`**, and the expected account's file, **`BEEPER_IDENTITY`** and **`writeIdentity`**. No contract semantics changed for other packages; the beeper package 1.3.0 (asks `^2.4`) now runs without a working token: its `check` passes while the in-app sign-in is on (`KLATCHLY_BEEPER_INAPP_SETUP`, default on) or a token exists, and its calls answer 502 `beeper_signed_out` while beeper-server is signed out (a `ConnectorError`: never 401/403). |
| 2.3.0 | unreleased (after 0.29.1) | **The protected resource metadata asked per path.** `ServerSpace.oauth.protectedResource(origin, path?)`: the core now passes the path read after `/.well-known/oauth-protected-resource` (`/api/public/<id>/…`, or `''` for the bare address), so a space with several resources (one MCP address per profile) names the one asked about in `resource`. An optional argument: an implementation written for 2.2 still fits and is unchanged (the snapshot lists the member as changed, the bump is a minor on purpose). First user: the MCP package (one address per profile, asks `^2.3`). After 0.30.1, changes in behaviour with no signature changed and no bump (2026-11-27, one source down hid the others): a connector that fails on the first page of a list merged over several (`GET /api/chats`, the chat and message searches) is left out of that page and of its cursor and named in the page's `unavailable` (its ids) instead of failing the list (all failing, or any failing on a later page, a cursor: the first failure, as before, so no source's items are skipped); a per-browser live feed that ends (`LiveSink.closed`) or stops answering (`LiveSession.ping` false) no longer closes the browser socket: the core opens a new one later (1 s doubling up to 60 s, the browser's subscriptions sent again), and tells the browser `ready` itself once every feed is ready or down (at most 5 s after the socket opened); a feed's own `ready` after that is forwarded; when every connector of the build keeps a feed (Beeper alone) and all are down, the browser socket is still closed (1011) as before. |
| 2.2.0 | unreleased (after 0.28.0) | **A space's public API and OAuth metadata; searching messages; what a chat displays.** **`ServerSpace.publicRoutes`**: a `Hono<Env>` mounted at `/api/public/<id>/` before the origin check and the session guard, for callers that bring no session and maybe no token yet (an OAuth client registering or trading a code, an MCP client discovering how to sign in): the core never reads the cookie there, caps the body at 64 KB, answers 404 while the package is off or the space hidden and to any other path under `/api/public/`; the module checks every credential and limits the rate itself, and may answer 401 with `WWW-Authenticate` where a protocol requires it, sparingly (ban rules count 401s). **`ServerSpace.oauth`** (`authorizationServer(origin)`, `protectedResource(origin)`; needs `publicRoutes`): the core serves the metadata at `/.well-known/oauth-authorization-server`, `/.well-known/openid-configuration` and `/.well-known/oauth-protected-resource`, each with the space's public path appended (`/api/public/<id>…`) or alone while one space only has metadata; `no-store`, `Access-Control-Allow-Origin: *`. **`PackageDetails.publicApi`**. The reserved id `public`. **`ChatReader.searchMessages(query, { chatIDs?, limit? })`** with **`SearchHit`** (a `ReadMessage` and its `chatID`) and **`SEARCH_MAX`** (50): every connector on, or the chats asked each of its own connector, merged newest first; a connector that fails is left out, all failing throws. **`ChatInfo.formatting`**: what the chat displays, by feature (2 = displayed), as the composer reads it (Instagram none, the bridge's capabilities otherwise), `null` for all the Markdown; **`ConnectorShape.displaysMarkdown(chat)`** (optional): a chat listing no formatting still displays Markdown (the beeper package: native Matrix chats). First user: the mcp package, which asks `^2.2`. |
| 2.1.0 | 0.26.2 | **A connector's own entries in the core's UI.** Client additions, all optional on `ConnectorUI`: **`newChat`** (`available(account)` on the launch path, `Entry`: a lazy component drawn in New chat under the chosen account's search, with **`ConnectorNewChatProps`** `accountID`, `network`, `open(chatID)`), **`links`** (`handles(href)` on the launch path; a plain click on such a link in a message shows `Dialog`, with **`ConnectorLinkProps`** `href`, `open(chatID)`, `close()`; middle and modified clicks keep the link's own behaviour) and **`chatActions`** (`list(chat)` gives **`ConnectorChatAction`** entries, `id` and `label` by language, added after the core's in the chat menu of the connector's own chats; choosing one shows `Dialog` with **`ConnectorChatActionProps`** `action`, `chat` (**`ConnectorChat`**), `close()`, `gone()` (the core drops the chat from its lists and leaves its conversation), `notify(text)`). The client sdk exports these five types. First user: the beeper package 1.2.0 (joining a Matrix room from New chat or a room's matrix.to link, leaving one from the chat menu; its server half serves `/api/beeper/matrix/join` and `/leave`) asks `^2.1`. |
| 2.0.0 | 0.26.0 | **The app is renamed Klatchly (formerly beep).** Change: `PackageInfo.beep` is now **`PackageInfo.klatchly`** (and `PackageDetails.klatchly`); nothing else. A package moves by renaming the field and widening its range to `'^2.0'`. |
| 1.26.0 | unreleased (after 0.25.1) | **Reads that stop with the browser.** Addition: **`upstreamSignal()`** (server sdk): the `AbortSignal` of the browser read a connector's call runs for (the relay's GET of the chat list, a search, a chat, its messages, one message), aborted once every browser request waiting on that read has gone; a connector passes it to its upstream calls for reads, never to writes; undefined outside such a read. Changes in behaviour, no signature changed: identical concurrent reads through the relay share one connector call (keyed by the whole request: method, path, query), and the first page of a chat list is kept a second (forgotten on any write through the API and on any source event; errors never kept); a source's `'ready'` recounts the badge from `unreadChats()` at once only when the last recount is at least 5 minutes old (then every 5 minutes, a failed one retried a minute later); the core drops a browser socket, and the Beeper connector its upstream sockets, after two pings in a row left unanswered instead of one (`LiveSession.ping` should tolerate one late answer). The beeper package passes the signal to its Desktop API reads, shares one chat scan for `unreadChats` (a minute, kept current by its chat upserts, read again after a read, a flag change or a reconnect) and asks `^1.26`. |
| 1.25.0 | unreleased (after 0.24.0) | **No default connector: every connector is one like any other.** Additions: **`ConnectorShape.longReactionKey(key)`** (a reaction key over 64 characters, up to 255 without whitespace or control characters, is one of its own, e.g. an image reaction's media URI; absent: 400), **`ConnectorShape.accountsPending()`** (it has not learnt its accounts yet, e.g. a first start before its upstream has listed them: meanwhile the account ids no connector claims are its own, so a network filter or a per-account setting still reaches it), client **`ConnectorTraits.mediaQuery(url)`** (the `/api/media` parameters naming one of its media references; the core adds the path, the type hint and the download name) and **`ConnectorTraits.displaysMarkdown(chat)`** (one of its chats that lists no formatting still displays Markdown). Changes in behaviour, no signature changed: `owns` absent is a deprecated legacy catch-all for chat and account routing only (still at most one per build); `/api/upload` without a chat goes to the one connector on with a plain `upload` (several: 400 `chat_required`; none: 409), and an upload ID the core does not know fits that connector only; `POST /api/inbox/low-priority/read-all` asks every connector on that can and adds up their counts (all failing: the first one's status; none: 409); the start rule is "at least one connector on", and `PackageDetails.keep` is only `'no-connector'` (`'default-connector'` is no longer produced); a long reaction key goes only to a connector whose `longReactionKey` takes it; the core's client defaults for a chat that no connector UI claims are neutral (no low-priority inbox, no relayed media or image reactions, no cached delivery ticks, no Markdown without listed formatting): the connector declares them (`lowPriority`, `fullDelivery`, `mediaQuery`, `thumb`, `displaysMarkdown`). The beeper package declares `owns` (Matrix room ids, `!…`), `ownsAccount` (the accounts it listed, kept in `beeper-accounts.json`; `accountsPending` until beeper-server first lists them), `longReactionKey` and a client half with these traits. |
| 1.24.0 | 0.23.0 | **A space's device API: `ServerSpace.bearerRoutes`** (a `Hono<Env>` mounted at `/api/bearer/<id>/` before the origin check and the session guard, for callers that are not a browser: the core reads no cookie there, refuses a request without an `Authorization: Bearer <token>` header of 16 to 256 URL-safe characters with 400 `bad_token`, caps the body at 64 KB, answers 404 while the package is off and to any other path under `/api/bearer/`; the package checks its own tokens). **Sending on its own: `ServerSpace.sends`**, **`ModuleContext.sender`** and the type **`ChatSender`** (`canSend(chatID)`, `send(chatID, text)`: a plain text message the way the composer sends it, in any chat of a connector that is on, logged with the package id, the connector id and the length, never the text; ConnectorError 400 / 404 for a bad id or text, a chat of no connector that is on, or once off). **`PackageDetails.sends`** and **`bearer`** (Settings → Extensions says so). **`ServerSpace.signedOutPage`** (its home page, `path` itself, opens the app's shell signed out too, then returns there with its query after sign-in; decided from the build's declarations only, no module code runs and on/off does not change the answer; every other page stays a 302 to `/`). **`SourceChat.isReadOnly`** (nothing can be sent there). Client sdk: **`prefillDraft(chatID, text)`** (text added to a chat's unsent draft, shown by its composer when the chat opens; never sent by itself). The reserved id `bearer`. Core, outside the contract: after sign-in the app returns to the page it showed over (an allow-list: a chat, a Settings page, a space's page), across an OIDC sign-in too (kept in the tab's sessionStorage, 10 minutes); the manifest's `share_target` (GET `/share`, only in a build with the share package). First user: the share package. |
| 1.23.0 | 0.22.0 | **`ChatReader.readAudio(chatID, messageID, index)`** and **`ReadAudio`** (`mime`, `data`, `duration?`, `voiceNote?`), **`READ_AUDIO_MAX`** (25 MB): a message's sound (a voice note or another audio attachment) read by the server, for the user who asked to transcribe it; 'too_large' beyond the cap, null when there is no such sound (the same semantics as `readImage`). Client: **`MessageMenuSlotProps.audio`** (the menu is about an audio attachment: its index) and **`AugmentationUI.audioMenu`** (its `message.Menu` also in the menu of an audio attachment without text; absent: text and pictures only, as before). First user: the transcribe package. |
| 1.22.0 | 0.21.3 | **Client sdk: `withStepUp(fn)` and `<StepUpPrompt />`**: for an action (not a settings page) whose server route uses `requireStepUp`. `withStepUp` runs it and, on a `step_up` refusal, opens the confirmation (the page renders `<StepUpPrompt />` once), then runs it again; closing the prompt rejects with the refusal. First user: the deck package (create a project, sign Claude in, take everything offline, restart or resume a session). |
| 1.21.0 | 0.21.0 | **`ChatReader.readRange(chatID, range)`**: a chat's messages over a period, oldest first (`since` / `until` ISO times, `fromMessageID`, or `afterOwn`: after the user's last own message), read page by page backwards, at most `max` (`READ_RANGE_MAX`, 2000); `truncated` when the period holds more (the newest kept), `reached` false when its start was not found. Client sdk: **`useChatSummary(chatID)`** (the chat's title and network, from the conversation's own query). First user: the ask package. |
| 1.20.0 | unreleased (after 0.19.1) | **Agent runtime: `jobsControl`** (optional, absent = false): with `jobs`, `AgentRuntime.pauseJob(agent, id)` and `resumeJob(agent, id)` pause and resume a task the runtime listed for that agent and resolve to the `RuntimeJob` as it is now (status 404: not one of its listed tasks). Nothing else of a task (run now, edit, remove) is in the contract. |
| 1.19.0 | unreleased (after 0.19.1) | **Agent runtime: optional capabilities** (all optional members, absent = false): `AgentRuntimeFeatures.otherSources` with `RuntimeConversations.listOther(agent)` (conversations started elsewhere, each with its `source`, read-only for the consumer; `history` reads them too), `jobs` with `AgentRuntime.jobs(agent)` and the new type `RuntimeJob` (`id`, `name`, `schedule`, `state`, `lastRun`, `lastStatus`, `nextRun`: a scheduled task, never its prompt), `readSync` with `RuntimeConversations.markRead(agent, id, read)` (the consumer's read state, best effort). |
| 1.18.0 | unreleased (after 0.19.1) | **`SpaceInfo.formerPaths`**: the homes a renamed space had before (`['/old']`), for notification links only. `/push-links.js` lists them (`former`) and the service worker opens a link to `/old` or `/old/<place>` at the same place under the space's `path` (a local translation, checked like any target). Nothing is served at a former path: no page, no API, no redirect. The registry refuses a former path that is not a plain `/<id>`, is reserved, is the space's own or another space's home, or is listed twice. |
| 1.17.0 | unreleased (after 0.19.1) | **Agent runtime contract** (`server/agentruntime.ts`, sdk types): `AgentRuntime` (a provider that runs agents: `features`, `configure`, `agents`, `agentsStatus`, `probe`, `isUp`, `usable`, `complete`, optional `disclosure`, `conversations`, `allowedHelpers`, `onInbound`, `onFollowUp`), `AgentRuntimeFeatures`, `RuntimeAgent`, `RuntimeAgentStatus`, `RuntimeConversation` (with `source?`), `RuntimeConversations`, `ConversationItem`, `RuntimeMessage`, `RunEvent`, `RunApproval`, `RuntimeRun`, `InboundMessage`, `InboundResult`, `RuntimeFollowUp`, `RuntimeText`. **`ServerSpace.shown`** (a space that does not show now: no button, no page, no API) and `hidden` in `PackageStatus.modules`. |
| 1.16.0 | unreleased (after 0.19.1) | **Capability declarations**: `PackageInfo.network`, `listen`, `files`, `spawns`; `PackageCapabilities`, `capabilitiesOf`, `PackageDetails.capabilities`. The registry refuses an entry that is neither a declared variable, a host name, `'*'` (network) nor `'data'` (files); `test/boundary.test.ts` checks the declaration against the server code. |
| 1.15.0 | unreleased (after 0.19.1) | **Client entry point** `client/src/sdk.ts`: named re-exports of the client contracts and of the core's client helpers packages use (requests, strings, lazy chunks, formats, navigation, UI pieces, step-up). A package's client code imports the core through it only. |
| 1.14.0 | 0.19.0 | Settings sub-pages and counts: `SettingsSection.segment`, `SettingsSection.useBadge`, `SettingsBodyProps` (`sub`); a space without a button: `SpaceModule.button: false`. |
| 1.13.0 | 0.18.16 | `ComposerApi.network` (`ComposerNetwork`: the chat's network name and its formatting support levels, `SupportLevel`), so a rewrite can shape its Markdown. |
| 1.12.0 | 0.18.15 | `ComposerSlots.inEdit`: an augmentation's ✨ section also in the inline message editor. |
| 1.11.0 | 0.18.13 | Contacts found by `ConnectorShape.newChat.searchContacts` may carry `inChats` and `chatID` (their direct chat, opened instead of starting one). Documented in `connector.ts`; outside the fingerprint, as the method returns `unknown[]`. |
| 1.10.0 | 0.18.10 | A source's sign-in QR code: `ConnectorShape.loginQR`, `LoginQR`, `ChatSources.loginQR`, `SourceInfo.qr`; sdk export `LoginQR`. |
| 1.9.0 | 0.18.9 | `ChatReader.readImage` and `ReadImage` (a picture of a message, read by the server); `MessageMenuSlotProps.image`; sdk export `ReadImage`. |
| 1.8.0 | 0.18.7 | `ChatInfo.replies` (whether the chat takes quoted replies). |
| 1.7.0 | 0.18.4 | `ReceiptSupport.replyTells` (replying always tells the network; the core sends the receipt after a reply in a discreetly read chat). |
| 1.6.0 | 0.18.1 | `ReceiptSupport.readAllLowPriorityByChat` (discreet reading per chat). |
| 1.5.0 | 0.18.0 | Discreet reading: `ConnectorShape.receipts`, `ReceiptSupport` (`readQuietly`, `send`, `sendAvailable`, `replyMayTell`, `readAllLowPriority`, `byDefault`, `note`); sdk export `ReceiptSupport`. |
| 1.4.0 | 0.17.1 | `ConnectorShape.uploadFor(chatID, file, signal)`: an upload bound to its chat, preferred over `upload` when there is one. |
| 1.3.0 | 0.17.0 | Step-up for sensitive settings: sdk `requireStepUp`, `stepUpState`, `StepUpState`. |
| 1.2.0 | 0.15.7 | `SettingsSection.icon` (Settings became a menu; an off package's pages are no longer listed, so `off` is no longer shown). |
| 1.1.0 | 0.15.6 | `ModuleContext.chatSources` for a space that declares `ServerSpace.chatSources: true` (`ChatSources`, `SourceAccount`, `SourceChat`, `SourceInfo`); `PackageDetails.chatSources`; account status in the connector contract: `Account.status` / `statusText` / `bridge` / `user` / `capabilities`, `AccountStatus`, `ConnectorShape.accountStatus`, `ConnectorShape.reconnectHint`. |
| 1.0.0 | 0.15.5 | First versioned API and its fingerprint. `PackageInfo.version`, `beep`, `requires` (an object of ranges), `enhances`, `optionalConfig`, `order`; `PackageAbout`, `ServerPackage.about`; `byOrder`, `EXTENSION_API`, `OffCause`, `PackageDetails`, `ExtensionsDetails`, `DependencyStatus`; `ClientPackage` extends `PackageInfo`; `ModuleContext.provider` also gives enhanced packages' providers; `ModuleContext.push`. |

Before 1.0.0 (Klatchly 0.15.0 to 0.15.4) the package contracts were unversioned: 0.15.1 brought providers and
augmentations (`ctx.provider`, `ctx.chats`), 0.15.2 frames (`toBrowsers`), `events` augmentations (`onEvent`,
`ctx.actor`) and provider listeners (`ctx.listen`), 0.15.3 the connector contract (`ConnectorShape`,
`ctx.feed`), 0.15.4 a second connector and the merged lists.

## 2. `PackageInfo` (`package.ts`)

What both halves of a package share (`server/extension.ts`). Spread into `definePackage` by both halves.

| Field | Type | Meaning |
|---|---|---|
| `id` | `string` | `[a-z][a-z0-9-]{0,31}`; also its folder `ext/<id>/` and its Settings namespace. |
| `version` | `string` | `x.y.z`. The major changes when what other packages use of it (`api.ts`) loses or changes something. |
| `klatchly` | `string` | The extension API versions it works with, an npm-style range (`'^2.0'`). Off otherwise. Called `beep` before 2.0.0 (app 0.26.0): rename it. |
| `requires?` | `Record<string, string>` | Packages it needs, with ranges (`{ llm: '^1.1' }`). Off unless they are on and match. |
| `enhances?` | `Record<string, string>` | Packages it works better with: used when on and matching, started before it, never a reason to be off. |
| `config?` | `readonly string[]` | Environment variables it needs (names). Off while one is unset or empty. |
| `optionalConfig?` | `readonly string[]` | Variables it reads that have a default or are optional. |
| `order?` | `number` | Its place among the other packages' (spaces, slots, ✨ sections, connectors' merge order, Settings): lower first, then id. Default 100. The whole-build test requires it. |
| `network?` | `readonly string[]` | (1.16) Where it connects: declared variables holding addresses, host names, or `'*'`. |
| `listen?` | `readonly string[]` | (1.16) Where it listens (`ctx.listen`): declared variables holding `host:port`. |
| `files?` | `readonly string[]` | (1.16) Files it reads or writes: `'data'` and declared variables holding a path. |
| `spawns?` | `boolean` | (1.16) It starts other programs or threads. |

The server half adds `about?: PackageAbout` (`name` and `description` by language code, English the fallback) and
`modules`. The client half adds `modules`, `settings?` and `events?`.

`SpaceInfo` (also in `package.ts`, shared by both halves of a space): `id`; `path` (`'/<id>'`); `segment?`, a
pattern for the one segment after `path` that names a place; `formerPaths?` (1.18), its homes before a rename, for
notifications delivered before it (the service worker translates them; never served).

## 3. Server sdk: `#core/sdk.js`

`web/server/sdk.ts`, the only core module a package's server code imports.

**Package and modules**

| Export | Kind | What it is |
|---|---|---|
| `definePackage` | function | Typed constructor of the server entry's default export (`ServerPackage`). |
| `space`, `connector`, `augmentation`, `provider` | functions | Typed constructors of the four module types. |
| `ServerPackage`, `ServerModule`, `ServerSpace`, `ConnectorModule`, `AugmentationModule`, `ProviderModule`, `ModuleContext` | types | The module contracts (section 6). |
| `PackageInfo`, `SpaceInfo`, `ModuleType`, `AugmentationScope`, `ModuleInfo` | types | Shared declarations (`server/extension.ts`). |

**Requests and responses**

| Export | Kind | What it is |
|---|---|---|
| `Env` | type | The Hono environment of the app's routes: `new Hono<Env>()`. |
| `jsonObject(c)` | function | The request body as a JSON object, else `null`. |
| `validId(v)` | function | The core's id check for path and query parameters. |
| `fail(c, e, route, source?)` | function | The answer to an upstream error (its status, logged without content; not logged once the browser has gone). |
| `upstreamSignal()` | function | (1.26) The signal of the browser read a connector's call runs for, aborted once every browser request waiting on it has gone: pass it to upstream calls for reads, never writes. Undefined outside such a read. |
| `clientIp(c)` | function | The client's IP as the core sees it (trusted proxies applied). |
| `RateLimiter` | class | Fixed-window limiter: `new RateLimiter(windowMs, perKey, global)`. |
| `requireStepUp` | middleware | (1.3) Refuses a sensitive change with 403 `{ error: 'step_up' }` without a recent sign-in or confirmation. |
| `stepUpState(c)`, `StepUpState` | function, type | (1.3) Time left and the methods the session can confirm with. |
| `setupClient`, `checkNeedsLogin`, `startSignIn`, `requestCode`, `submitCode`, `stateWith`, `isEmail`, `maskEmail`, `SignInError`, `SetupClient`, `SetupReply`, `CodeOutcome` | functions, class, types | (2.4) Signing beeper-server in, step by step, as the CLI's `beeper signin` does (the beeper package's Settings → Beeper). The token comes back once; never log it, nor the code. |
| `BEEPER_DATA_TOKEN`, `BEEPER_PENDING_TOKEN`, `BEEPER_IDENTITY`, `TokenRecord`, `writeTokenRecord`, `parseTokenRecord`, `writeIdentity` | constants, type, functions | (2.4) The data token of the data volume (a JSON record, 0600, replaced atomically), the one kept aside for another account, and the account the in-app sign-in expects. |

**State, logs, notifications, strings**

| Export | Kind | What it is |
|---|---|---|
| `dataPath(name)` | function | Path of a JSON file of the data volume; a plain `*.json` name, never a path. |
| `readPrivateJson(name, parse?, opts?)` | function | (2.6) A private JSON file of the data volume: undefined when missing; `parse` checks and shapes it (undefined: unusable, read as absent); throws `PrivateFileError` when unreadable, too large (`opts.maxBytes`, default 16 MB) or not JSON. |
| `writePrivateJson(name, value, opts?)` | function | (2.6) Writes it whole: mode 0600, a new temporary file synced then renamed (atomic), nothing logged. Throws when the value is not JSON, is over `opts.maxBytes` (default 16 MB, the reader's cap: `PrivateFileError` `too_large`) or the disk refuses; the old file stays. |
| `PrivateFileOptions` | type | (2.6) `maxBytes`: the largest file read or written by the two helpers above; give the same to both. |
| `removePrivate(name)` | function | (2.6) Removes it (and an older writer's `<name>.tmp`); nothing to do when missing. |
| `readSecretFile(path, opts?)` | function | (2.6) A secret given in a file (a `*_FILE` variable), trimmed, at most `opts.maxBytes` (64 KB). Throws `PrivateFileError`; the message names the path and the reason, never the content. |
| `PrivateFileError`, `PrivateFileProblem` | class, type | (2.6) `file` (a data file's name or a secret's path) and `problem`: `missing`, `unreadable`, `invalid`, `too_large`, `empty`. |
| `log(scope, msg, extra?)` | function | A log line; no user content in it. |
| `pushAll(payload, sessionHash?)`, `Payload` | function, type | Web Push to the signed-in devices. Packages prefer `ctx.push`, which stops once the package is off. |
| `spaceViewedBy(session, space)` | function | Whether that device is looking at the space now (spare it the space's own pushes). |
| `browserPresence()`, `onBrowserPresence(f)`, `BrowserPresence` | function, type | (2.9) How many browser sockets are open and how many windows are visible now, and a listener called when that changes (returns the unsubscribe). |
| `suppressedFor(session, chatID)` | function | Whether that device already sees this chat (or the app in the foreground). |
| `pick(catalog, lang?)` | function | A catalog's entry for a language, English the fallback. |
| `toPlainText(s)` | function | Message text as the user reads it (rich bodies to plain text). |
| `senderLabel(name, id, member)` | function | A sender's label as the core shows it. |
| `BrowserFrame` | type | A frame for the browsers (`ctx.toBrowsers`). |

**Chat access (types only; the objects come in `ModuleContext`)**

| Export | What it is |
|---|---|
| `ChatReader`, `ReadMessage`, `ReadAttachment`, `ReadImage`, `ReadAudio`, `ReadRange`, `ReadRangeResult`, `READ_RANGE_MAX`, `READ_IMAGE_MAX`, `READ_AUDIO_MAX`, `READ_MEDIA_MAX`, `SearchHit`, `SEARCH_MAX` | `ctx.chats` of an augmentation: `readMessage`, `recentMessages`, `readImage` (1.9), `readRange` (1.21), `readAudio` (1.23), `searchMessages` (2.2: across connectors or given chats, hits with their `chatID`, at most `SEARCH_MAX`), declared fields only (since 2.10 a message's `id` and its attachments described in `media`, never their URLs), each call logged with the package id. |
| `ChatActor`, `ChatEvent`, `ChatInfo`, `EventMessage` | An `'events'` augmentation's stream (`onEvent`) and `ctx.actor`: `recentMessages`, `chat`, `canSend`, `send`. `ChatInfo.formatting` (2.2): what the chat displays (null: all the Markdown). |
| `ChatSources`, `SourceAccount`, `SourceChat`, `SourceInfo` | (1.1) `ctx.chatSources` of a space that declares it: `accounts`, `chats`, `recentChats`, `loginQR` (1.10); content-free; `SourceChat.isReadOnly` since 1.24. |
| `ChatSender` | (1.24) `ctx.sender` of a space that declares `sends: true`: `canSend(chatID)`, `send(chatID, text)` (plain text, the composer's path, each send logged with the package id, the connector id and the length, never the text); (2.21) `edit(chatID, messageID, text)` and `deleteMessage(chatID, messageID)` (one of the user's own messages, deleted for everyone; refusals as `ConnectorError`). |

**Agent runtimes** (`server/agentruntime.ts`, since 1.17; types only, but `INBOUND_LIMITS` since 2.12 and `CLARIFY_LIMITS` since 2.13)

| Export | What it is |
|---|---|
| `AgentRuntime` | A provider that runs agents (section 6), for the package that shows them. |
| `AgentRuntimeFeatures` | What it can do beyond the core operations: `conversations`, `streaming`, `stop`, `organize`, `images`, `approvals`, `helpers`, `inbound`, `tools`, `mainAgent`; optional (1.19): `otherSources`, `jobs`, `readSync`; (1.20): `jobsControl`; (2.13): `clarify`; (2.14): `archive`; (2.18): `recover`. |
| `RuntimeAgent`, `RuntimeAgentStatus`, `RuntimeText` | An agent as its consumer configures it (`id`, `label`, `description`, `helpers`, `space`, `inbox`, `instructions`), with `up`; a text by language. |
| `RuntimeConversations`, `RuntimeConversation`, `ConversationItem` | Capability `conversations`: list, create, get, update (`organize`), remove, `archive` (`archive`, 2.14), `recover` (`recover`, 2.18), history, send, `listOther` (`otherSources`, 1.19), `markRead` (`readSync`, 1.19); a conversation (`source?`: its origin, set on every conversation of `listOther`; `archived?` (2.14): found by `get` though archived); a history line. |
| `RuntimeJob` | (1.19) Capability `jobs`: a scheduled task of an agent as a user sees it (`id`, `name`, `schedule`, `state`, `lastRun`, `lastStatus`, `nextRun`), never its prompt; what `pauseJob` / `resumeJob` resolve to (`jobsControl`, 1.20). |
| `RuntimeMessage`, `RuntimeRun`, `RunEvent`, `RunApproval` | A turn (text, data-URL images) and its run: normalized events (`delta`, `text`, `tool`, `approval`, `status`, `error`), `stop`, `approve` and (2.13) `onClarify` / `clarify` per capability. |
| `RunClarify`, `RunClarifyChoice`, `RunClarifyEvent`, `RunClarifyAnswer`, `CLARIFY_LIMITS` | (2.13) Capability `clarify`: a question a run waits on, what happens to it, its answer and their bounds. |
| `InboundMessage`, `InboundResult`, `RuntimeFollowUp` | What an agent posts itself (`inbound`) and the consumer's answer; helpers' late results (`helpers`). |
| `InboundPriority`, `InboundAction`, `InboundAttachment`, `INBOUND_LIMITS` | (2.12) A posted message's priority, buttons and files, and the bounds both sides check. |

**Connectors** (`server/connector.ts`)

| Export | What it is |
|---|---|
| `ConnectorShape` | The connector contract (section 6). |
| `ConnectorError` | Thrown with a chosen status and code (e.g. 409 `forbidden_message`); else `failure` or 502. |
| `Account`, `AccountStatus`, `Attachment`, `Chat`, `ChatFlag`, `ChatSearchQuery`, `Message`, `Page`, `MediaRef`, `MediaTab`, `NewChatCaps`, `UploadOutcome`, `Failure`, `LoginQR` | The canonical model (the Desktop API's shapes) and the method types. |
| `SourceEvent`, `SourceFeed` | What a connector sends through `ctx.feed`: `ready`, `closed`, `chat.upserted`, `message.upserted`, and browser frames. |
| `LiveSession`, `LiveSink` | A per-browser live feed (`openLive`). |
| `ReceiptSupport` | (1.5) Discreet reading. |
| `contentDisposition`, `mediaSecurityHeaders`, `mediaType` | The core's media relay headers (sandbox CSP, nosniff), type allowlist and disposition. |
| `rangedRelay`, `RangeCache`, `Upstream` | Range served over a source that may ignore it. |
| `isMime`, `sanitizeFileName`, `MAX_UPLOAD_BYTES` | The core's upload checks and cap. |
| `MAX_GROUP`, `MAX_TITLE` | The bounds of a new group chat. |

## 4. Client sdk: `client/src/sdk.ts`

Since 1.15. Imported by a package's client code as `'../../../client/src/sdk'`; named re-exports only. A package's
launch entry (`client/index.tsx`) should import only what the shell needs before its chunk (`definePackage`, the
constructors, `lazyChunk`).

| Group | Exports | What they are |
|---|---|---|
| Module contracts | `definePackage`, `space`, `augmentation`, `connector` | Typed constructors of the client entry. |
| | `ClientPackage`, `ClientModule`, `SpaceModule`, `AugmentationUI`, `ConnectorUI`, `ConnectorTraits` | The client modules (section 6). |
| | `ConnectorNewChatProps`, `ConnectorLinkProps`, `ConnectorChat`, `ConnectorChatAction`, `ConnectorChatActionProps` | (2.1) What New chat, a message's link and the chat menu hand a connector's entries. |
| | `ConnectorMessageEdit` | (2.15) What the conversation hands a connector's own save of an edit (`ConnectorUI.messageEdit`). |
| | `SpaceListProps`, `SpaceMainProps`, `SpaceControllerProps` | Props of a space's list, pane and controller. |
| | `ComposerApi`, `ComposerNetwork`, `ComposerSlots`, `ComposerMenuProps`, `ComposerToolsProps`, `RewriteNote` | The composer's slots and what it hands an augmentation. |
| | `ConversationSlotProps`, `ConversationPanelProps`, `MessageSlotProps`, `MessageMenuSlotProps`, `Message` | Conversation and message slots. |
| | `SettingsSection`, `SettingsBodyProps` | A Settings page. |
| | `PackageFrame`, `ModuleInfo` | A frame from the server half; the server half's public values. |
| Lazy chunks | `lazyChunk(load, name)`, `Chunk` | A component loaded on first use: `lazyChunk(() => import('./X'), 'X')`. |
| Requests | `request(method, path, body?)`, `qs(o)`, `HttpError` | Calls to `/api` with the session cookie and CSRF header; a query string; a refusal (`status`, `code`). |
| Strings | `useT()`, `Messages`, `useCatalog(catalog)`, `localized(catalog, code?)`, `useLang()`, `lang()` | The core's typed catalog; a package's catalog by language (English fallback); the UI language. |
| Server info | `useModuleInfo(pkg, type, id)` | The module's `info` from `GET /api/extensions`, while its package is on. |
| Connector setups | `useConnectorSetups()` (2.5) | The setups (`ConnectorSetup`: `id`, `name`, `icon`, `Panel`) of the connectors that are on, for an accounts page. |
| Formats | `relativeTime`, `dateTimeOf`, `timeOf`, `fileSize`, `looseText` | Dates, times and sizes in the UI language; a message's text as one plain line. |
| Navigation | `backToList`, `fromListState`, `replaceKeepState`, `phoneLayout` | Navigation inside a space as the core's lists do it; the one-pane layout (under 800 px). |
| UI pieces | `ConnBar`, `ChatsSkeleton`, `MessagesSkeleton`, `NetworkBadge`, `networkName`, `useToast`, `useSheetDrag`, `useDismiss`, `autosize` | Connection banner, skeletons, a network's mark and name, the toast line, a sheet's drag to close, a popover's outside click and Escape, an auto-growing field. |
| Chat | `useChatSummary` | (1.21) The chat's title and network, for a component in a conversation. |
| Drafts | `prefillDraft(chatID, text)` | (1.24) Adds text to a chat's unsent draft (after what is there, mentions kept), shown by its composer when the chat opens: a shared link, never sent by itself. |
| Step-up | `useStepUp`, `stepUpLocked`, `StepUpBox`, `StepUpLeft`, `isStepUpError` | The core's confirmation box for a sensitive Settings page (with the server's `requireStepUp`). |

## 5. What Settings → Extensions reads

`GET /api/extensions` (signed in): `ExtensionsReply`, one `PackageStatus` per package (`id`, `active`, `reason?`,
`modules` with their type, id, a space's `path` and `segment`, and `info` while on).

`GET /api/extensions/details`: `ExtensionsDetails` (`api`: this build's `EXTENSION_API`; `packages`:
`PackageDetails`, with version, `klatchly` and `apiOk`, `about`, `state` (`on` / `off` / `disabled`), `cause`
(`OffCause`), modules with an augmentation's `scope`, `chatSources`, `capabilities`, `requires` / `enhances`
(`DependencyStatus`), `requiredBy`, `enhancedBy`, `dependants`, `canDisable` / `keep` (since 1.25 only
`'no-connector'`: the last connector on), `canEnable`, `needs`; since 1.24 `sends` and `bearer`; since 2.2 `publicApi`).

`PUT /api/extensions/<id>` `{ enabled, withRequired? }` turns a package off or on for the whole server.

## 6. Module contracts

**Every module** (`ModuleBase`, `server/registry.ts`): `id`; `check?()` (readiness beyond `config`, evaluated once
at startup; a reason keeps the package off until a restart); `start?(ctx)`; `stop?()` (must leave nothing
running); `routes?` (a `Hono<Env>` at `/api/<id>/`); `mounts?` (more `/api/<key>/` prefixes, for modules moved
out of the core); `info?()` (public values for the client half); `logPath?(path)` (a log template hiding its ids).

**`ModuleContext`** (given to `start`):

| Member | Who gets it | What it is |
|---|---|---|
| `provider(id)` | all | An active provider of a package it requires or enhances (or its own); look it up when needed. |
| `push(payload)` | all | Web Push, ignored once the package is off. |
| `toBrowsers(frame)` | all | A content-free frame over `/api/ws`, of type `<module id>` or `<module id>.<x>`. |
| `chats` | augmentations | `ChatReader`: what the user acts on. |
| `actor` | `'events'` augmentations | `ChatActor`: acting in chats on its own, each call logged. |
| `chatSources` | spaces with `chatSources: true` | `ChatSources`: accounts and chat figures, content-free. |
| `sender` | spaces with `sends: true` | (1.24) `ChatSender`: plain text messages in the user's name, the composer's path, logged without content; (2.21) editing and deleting the user's own. |
| `listen(host, port, handler)` | providers | A listener of its own on a specific IPv4 address; closed after `stop`. |
| `feed` | connectors | `SourceFeed`: events into the core, frames to the browsers. |

**Space** (`ServerSpace` + `SpaceModule`): server side `SpaceInfo`, `chatSources?` and `shown?()` (1.17: false hides
it while its package is on: no button, no page, its API 404; its notification targets stay listed), `sends?` (1.24:
`ctx.sender`), `bearerRoutes?` (1.24: its device API at `/api/bearer/<id>/`, a Bearer token the only way in, the
token the package's own; never 401/403), `publicRoutes?` (2.2: its public API at `/api/public/<id>/`, no session, no
cookie read, 64 KB, the module's own credentials and rate limits; 401 only where a protocol requires it, rationed),
`oauth?` (2.2, with `publicRoutes`: its OAuth authorization server and protected resource metadata, served by the core
at the well-known addresses; 2.3: `protectedResource` is given the path asked about) and `signedOutPage?` (1.24: its home opens the app's shell signed out, for a
page whose query carries what the user brought, never one that shows data); client side `label`,
`icon`, `List`, `Main`, `Controller?`, `useBadge?`, `badgeLabel?`, `listPlaces?`, `button?` (1.14). The sidebar
button is `open-<id>`, its colour class `sec-<id>`.

**Connector** (`ConnectorShape`, `server/connector.ts`): required `capabilities` (`actorSend`, `flags`),
`accounts`, `listChats`, `searchChats`, `searchMessages`, `chat`, `messages`, `message`, `send`, `markRead`,
`unreadChats`; optional `owns` / `ownsAccount` (every connector declares them; without `owns`: a legacy catch-all,
deprecated since 1.25), `accountsPending` (1.25: accounts not learnt yet, the unclaimed ones are its own), `failure`, `edit`, `deleteMessage`, `react` / `unreact`, `longReactionKey` (1.25), `archive`,
`update` (flags), `readAllLowPriority`, `mediaMessages`, `upload`,
`uploadFor` (1.4), `media` (`params`, `parse`, `fetch`), `mediaRoutes`, `attachmentSource`, `newChat`, `openLive`,
`receipts` (1.5), `accountStatus` and `reconnectHint` (1.1), `loginQR` (1.10), `displaysMarkdown` (2.2: its chats that list no formatting display Markdown, `ChatInfo.formatting` null), `localFlags` (2.5: flags the core keeps for it), `login` (2.7: connecting and reconnecting its accounts step by step), `threads` (2.20: threads in its chats, `ThreadSupport`). What a connector lacks, the core
answers with 409 `unsupported`. Client side, `ConnectorUI` (`ConnectorTraits`: `id`, `name`, `networks`, `owns`,
`lowPriority`, `textOnly`, `fullDelivery`, `mediaURL`, `thumb`, `mediaQuery` and `displaysMarkdown` (1.25), `voiceNotes` (2.16, 2.17); and
`icon`; since 2.1 `newChat` (an entry in New chat for some of its accounts), `links` (links in messages it opens in
the app) and `chatActions` (entries in its chats' menu), each a launch-path test and a lazy component; since 2.5 `setup` (its own setup panel, shown by an accounts page only: a connector with no other setup UI requires the accounts package); since 2.15 `messageEdit` (its own save of an edit, on the launch path: e.g. a recall and a new message where its network has no edit)).

**A connector's attachment capabilities.** Each chat a connector returns should say what files it takes, in
`Chat.capabilities.attachments` (the Desktop API's shape, `AttachmentCaps` in `server/attachplan.ts`): one entry per
slot (`m.image`, `m.video`, `m.audio`, `m.file`, `fi.mau.gif`), each with `mimeTypes` (type → support level, `1` or
`2` accepted; `image/*` and `*/*` wildcards), `caption` (a level: whether text can go with it) and `maxSize` (bytes).
The composer (accepted types, "Send as file", "Too large for this network"), forwarding (`server/forward.ts`) and the
composer's photo shrinking (upcoming: a picture over `maxSize` re-encoded within it) read them through
`attachmentPlanFor`. A picture whose type no `m.image` entry lists goes as a file when `m.file` takes it. An empty list
(`attachments: {}`) means no files at all: the composer offers none and forwarding refuses up front. Without any
`capabilities` (an empty object), no limits are known: every file is offered at any size and only the connector's
`send` (or its network, later) can refuse it, after the upload. Declare only what `send` can actually deliver.
For example, a connector whose network takes photos but whose own code cannot send them yet declares
`attachments: {}`, then the network's documented limits once it can.

**Augmentation** (`AugmentationModule` + `AugmentationUI`): server side `scope: 'on-demand'` (no `onEvent`) or
`scope: 'events'` with `onEvent(ev)`; client side `composer?` (`Menu`, `Tools?`, `useAvailable?`, `hint?`,
`inEdit?`), `Header?`, `Conversation?`, `message?` (`Actions?`, `Below?`, `Menu?`, `flip?` since 2.19: the back of the bubble, `MessageFlip`), `audioMenu?` (1.23: its `Menu` also on an audio attachment, with `MessageMenuSlotProps.audio`).

**Provider** (`ProviderModule`): `status()` (`{ ready, detail? }`), `reserves?()` (hosts of its listener, refused to
the app whatever the package's state). Its own type is exported by its package's public entry, `ext/<id>/api.ts`
(types only), fingerprinted in `ext/<id>/contract.json` against the package's `version`.

**Agent runtime** (`AgentRuntime`, 1.17): a provider whose type is the core's, for contracts several packages
implement and one consumes (as `ConnectorShape` for connectors). Core operations: `features`, `configure(list |
null)` (the consumer's agents for it; null: its own list), `agents()`, `agentsStatus()`, `probe`, `isUp`, `usable`,
`complete(agent, messages)` (stateless). Optional, per capability: `disclosure(agent)` (who receives the messages),
`conversations` (`conversations`; `update` with `organize`), `allowedHelpers` and `onFollowUp` (`helpers`),
`onInbound` (`inbound`); a run's `stop` (`stop`) and `approve` (`approvals`); since 1.19 `conversations.listOther`
(`otherSources`: conversations started elsewhere, read-only for the consumer), `jobs(agent)` (`jobs`: scheduled tasks,
read-only) and `conversations.markRead` (`readSync`: the consumer's read state, best effort); since 1.20 `pauseJob` and
`resumeJob` (`jobsControl`: a listed task paused or resumed, nothing else). Errors carry a numeric `status` (404,
409, 503…). The consumer finds a runtime with `ctx.provider(<id>)`, so it `enhances` the runtime's package. In this
tree: `hermes` (its `HermesProvider` is `AgentRuntime`), and the `agents` package's own runtime on `llm`.

**Client package** (`ClientPackage`): `PackageInfo` spread in, `modules`, `settings?` (`SettingsSection`: `id`,
`title`, `Body`, `icon?` (1.2), `segment?` and `useBadge?` (1.14), `off?` unused), `events?` (frame handlers by
type), `Banner?` (2.4: a component over the chat list, on the launch path, null when there is nothing to say) and
`useCoveredSources?(on)` (2.4: the connectors that banner explains now, left out of the core's "unavailable" notice).

## 7. Storing credentials and secrets

A package that keeps a credential (an app's secret, an API key, an OAuth token, a refresh token, a device token) or
any private state keeps it the way the core does. The rules:

**Use the sdk's helpers, never your own file code.** `writePrivateJson(name, value)` writes a file of the data
volume whole, mode 0600 whatever the umask, into a new temporary file of the same directory that is synced and then
renamed over the old one: a reader sees the old content or the new, never a part, and a failure leaves the old file
and no temporary one. `readPrivateJson(name, parse?)` reads it back: undefined when it does not exist, `parse` to
check what was read (drop unknown fields, return undefined for something unusable), a `PrivateFileError` when it
exists but cannot be read, is too large or is not JSON (decide: start empty, set it aside as `<name>.bad-<time>` as
the llm package does, or refuse). Both refuse a file over 16 MB: a store that can grow past it gives the same
`{ maxBytes }` to both and keeps what it writes below (the transcribe package drops its oldest transcripts). `removePrivate(name)` deletes it. Names are `dataPath`'s (`[a-z0-9][a-z0-9._-]*\.json`, no path).
The writes are synchronous: two writes of one file in the process never interleave. Keep a credential in a file of
its own (`<id>-keys.json`, `<id>-token.json`) rather than in the file of settings a page reads, so that no view of
the settings can ever hold it.

**Never return a secret through an API.** A route answers whether one is set (`set: true`, `secretSet: true`, "key
set"), never the value, nor a part of it, nor its length; a form sends a new value or nothing. Keep secrets out of
`publicRoutes` and `bearerRoutes` answers entirely, and out of anything a browser frame or a push carries. Store a
token you issue yourself as its hash only (SHA-256 of 32 random bytes), shown once, compared in constant time (the
share and mcp packages).

**Never log one**, nor a token, an authorization code, a PKCE verifier, a password or a recovery key: log the event,
an id, a length, a status. The helpers log nothing and their errors carry only the file's name and the reason. Do
not put a secret in an error message either (they reach logs).

**Sensitive changes need a step-up.** The routes that set, replace or remove a credential, or start a sign-in that
will store one, go behind `requireStepUp` (403 `{ error: 'step_up' }` without a recent sign-in or confirmation), on
top of what the core already checks for every `/api/` route (the session cookie, the Origin, the body limit). The
client shows the core's confirmation at the top of the panel: `useStepUp()`, then `StepUpBox` while it is locked
(`StepUpLeft` otherwise), as the lark package's setup does; an action outside a settings page uses `withStepUp`.

**The server's configuration wins.** A credential given by the server's environment (a variable, a `*_FILE` secret
read with `readSecretFile`) takes precedence over one entered in the app, and the panel says so and locks the form
(the lark package's `credentialSource: 'server'`). Read a secret file at start or at each use, never log it, and
keep the package off (`check()`) or idle while it is missing or empty.

**A new credential drops what was obtained with it.** Changing or removing an app's credential (an OAuth app's
secret, a provider's key) deletes the tokens obtained with it (`removePrivate`), and tokens keep the app they were
issued to so that a token of another app is never used (lark: `app` in `lark-token.json`).

**What the core does NOT do.** It does not encrypt what packages keep: the protection of the data volume is the
file modes (0600, owned by the server's uid), the container's isolation and the host's security, including its
backups. Anyone who can read the data volume (root on the host, a backup) can read the credentials in it. The core
reads and writes these files in one place (`server/private.ts`), so that encryption at rest could be added there
later without touching a package; it is not there today. A package's server half also runs with the core's rights
(extensions.md, section 2): these rules make an honest package safe, they do not sandbox a dishonest one.
