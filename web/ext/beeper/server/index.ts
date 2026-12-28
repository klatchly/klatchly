import { Hono } from 'hono';
import { connector, definePackage, type Env } from '#core/sdk.js';
import { beeperPackage, isBeeperChatID } from '../package.js';
import { beeperAbout, beeperDiscreetNote } from '../locales/index.js';
import { desktop } from './desktop.js';
import { flushDelivered } from './delivery.js';
import { BeeperEvents, closeLiveSessions, openLive } from './events.js';
import { health, isBlocked } from './health.js';
import { dropScan, mediaMessages, readAllLowPriority, unreadChats } from './inbox.js';
import { beeperReceipts, flushLocalRead } from './localread.js';
import { attachmentSource, beeperReactionKey, mxcMedia } from './mxc.js';
import { accountsPending, flushAccounts, knownAccount } from './accounts.js';
import { login, stopLogins, withLogins } from './login.js';
import { matrixRoutes, stopMatrix } from './matrix.js';
import { newChat } from './newchat.js';
import { streamUpload } from './upload.js';
import { setSetupPush, setupRoutes } from './setup.js';
import { onTokenChange, tokenProblem, upstreamFailure } from './upstream.js';

// Beeper's server half: one connector, like any other (no longer the default one): its chats are Matrix room ids,
// its accounts those beeper-server lists (accounts.ts; until it first has, those no other connector claims).

// beeper-server's own state (health.ts): checked now and then, and at once on a refused token; while signed out, the
// connector runs without a working token (calls answer 502 beeper_signed_out) and Settings → Beeper signs it in again
// (setup.ts). A new token (signed in here, or a token file changed) reconnects every socket with it.

let events: BeeperEvents | undefined;
let offs: (() => void)[] = [];

// Its API: Matrix rooms (matrix.ts) and beeper-server's state and setup (setup.ts), under /api/beeper/.
const routes = new Hono<Env>().route('/', matrixRoutes).route('/', setupRoutes);

export default definePackage({
  ...beeperPackage,
  about: beeperAbout,
  modules: [
    connector({
      id: 'beeper',
      check: tokenProblem,
      owns: isBeeperChatID,
      ownsAccount: knownAccount,
      // First start, before beeper-server has listed them: the accounts no other connector claims (accounts.ts).
      accountsPending,
      capabilities: { actorSend: true, flags: ['isPinned', 'isMuted', 'isLowPriority'] },
      // Native Matrix chats list no formatting yet show all the Markdown (as the client half's traits.ts says).
      displaysMarkdown: (chat) => chat.accountID === 'matrix',
      failure: upstreamFailure,
      // Discreet reading: kept in Klatchly (localread.ts); the explicit read is the Desktop API's, which sends the receipt.
      receipts: beeperReceipts(beeperDiscreetNote, (onRead, quiet) => readAllLowPriority(onRead, quiet)),
      ...desktop,
      // The accounts page's view: with what the local bridges' logins say (one that needs a sign-in, or lost).
      accountStatus: async () => withLogins(await desktop.accounts()),
      // Reconnecting an account, or connecting one, through its bridge (login.ts; Settings → Networks).
      login,
      unreadChats,
      readAllLowPriority,
      mediaMessages,
      upload: streamUpload,
      media: mxcMedia,
      longReactionKey: beeperReactionKey,
      attachmentSource,
      newChat,
      openLive,
      // Threads (threads.ts): Slack's and those of any network with threads but no replies; the core reads a thread
      // back from the chat's pages.
      threads: {},
      // Joining and leaving Matrix rooms with the Beeper account (matrix.ts: /api/beeper/matrix/…).
      routes,
      // A verification's id is beeper-server's, not ours to log.
      logPath: (path) => path.replace(/^(\/api\/beeper\/setup\/verifications\/)[^/]+/, '$1:id'),
      start(ctx) {
        const ev = new BeeperEvents(ctx.feed!, () => !isBlocked(health.health));
        events = ev;
        offs = [
          // A new token: what was read with the old one is read again, every socket reconnects with the new one.
          onTokenChange(() => {
            dropScan();
            closeLiveSessions();
            ev.restart();
          }),
          // Working again after being signed out or unreachable: the socket starts over now (backoff reset), and the
          // browsers' feeds are opened again by the core.
          health.onChange((h, before) => {
            if ((isBlocked(before) || before === 'down') && !isBlocked(h) && h !== 'down') {
              closeLiveSessions();
              ev.restart();
            } else if (ev.waiting && !isBlocked(h)) ev.restart();
          }),
        ];
        setSetupPush(ctx.push);
        health.start(ctx.push, ctx.toBrowsers);
        ev.start();
      },
      stop() {
        for (const off of offs) off();
        offs = [];
        health.stop();
        setSetupPush(undefined);
        events?.stop();
        events = undefined;
        flushDelivered();
        flushLocalRead();
        flushAccounts();
        stopMatrix();
        void stopLogins();
      },
    }),
  ],
});
