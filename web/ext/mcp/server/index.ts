import { augmentation, definePackage, space } from '#core/sdk.js';
import { mcpAbout } from '../locales/index.js';
import { mcpPackage, mcpReaderModule, mcpSpace } from '../package.js';
import { resetActivity } from './activity.js';
import { caps, resetCatalog } from './caps.js';
import { resetDrafts } from './drafts.js';
import { resetLimits } from './limits.js';
import { authorizationServer, protectedResource, resetCodes } from './oauth.js';
import { publicRoutes } from './publicapi.js';
import { mcpRoutes } from './routes.js';
import { resetSent } from './sent.js';
import { resetStore } from './store.js';

// MCP for agents, the server half. Two modules, as the core hands capabilities out:
// - the space (/mcp, no sidebar button: the OAuth consent page): Settings' API (/api/mcp/, routes.ts), the public
//   API (/api/public/mcp/: the MCP endpoint and OAuth, publicapi.ts), the OAuth metadata the core serves at the
//   well-known addresses; it reads the chat list (chatSources: which chats exist, their network) and sends (sends);
// - an 'events' augmentation (mcp-reader) for what only augmentations get: reading a chat's messages, searching
//   (ModuleContext.chats) and a chat's details (ModuleContext.actor: what its network displays). It ignores the stream.
// What an agent sees is decided here, on the server, for every call (scope.ts).

function forget(): void {
  resetStore();
  resetCatalog();
  resetDrafts();
  resetSent();
  resetCodes();
  resetActivity();
  resetLimits();
}

export default definePackage({
  ...mcpPackage,
  about: mcpAbout,
  modules: [
    space({
      ...mcpSpace,
      chatSources: true,
      sends: true,
      routes: mcpRoutes,
      publicRoutes,
      oauth: { authorizationServer, protectedResource },
      // The consent page (/mcp?response_type=code&client_id=…) opens signed out too: the shell signs in, then shows
      // it with its query.
      signedOutPage: true,
      start: (ctx) => {
        if (!ctx.chatSources || !ctx.sender) throw new Error('no chat sources or sender');
        forget();
        caps.sources = ctx.chatSources;
        caps.sender = ctx.sender;
        caps.push = (p) => ctx.push(() => p);
      },
      stop: () => {
        caps.sources = undefined;
        caps.sender = undefined;
        caps.push = undefined;
        forget();
      },
    }),
    augmentation({
      ...mcpReaderModule,
      scope: 'events',
      // Only its readers are wanted: new messages are not watched.
      onEvent: () => {},
      start: (ctx) => {
        if (!ctx.chats || !ctx.actor) throw new Error('no chat reader');
        caps.reader = ctx.chats;
        caps.actor = ctx.actor;
      },
      stop: () => {
        caps.reader = undefined;
        caps.actor = undefined;
      },
    }),
  ],
});
