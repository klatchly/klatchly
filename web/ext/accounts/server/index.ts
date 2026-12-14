import { definePackage, log, space } from '#core/sdk.js';
import { accountsPackage, networksSpace } from '../package.js';
import { accountsAbout } from '../locales/index.js';
import { accountsRoutes, setAccountsPush } from './routes.js';
import { source, useSources } from './source.js';

// The accounts package's server half: the Accounts space's API at /api/networks/*, on what the core lets it read of
// the chat sources (ModuleContext.chatSources, which it declares): the accounts, their figures, and since 1.4 the
// sources' logins (Reconnect). No config: on whenever it is built in, with whatever connectors are on. While on, the
// accounts are looked at every minute, so that one in trouble or no longer listed alerts the devices even with no
// page open (routes.ts, alerts.ts).

const CHECK_MS = 60_000;
const routes = accountsRoutes(source);
let timer: NodeJS.Timeout | undefined;

export default definePackage({
  ...accountsPackage,
  about: accountsAbout,
  modules: [
    space({
      ...networksSpace,
      chatSources: true,
      routes,
      logPath: (p) => p.replace(/^\/api\/networks\/(account|forget)\/[^/]+/, '/api/networks/$1/:id').replace(/^\/api\/networks\/login\/[0-9a-f-]{36}/, '/api/networks/login/:id'),
      start: (ctx) => {
        useSources(ctx.chatSources);
        setAccountsPush(ctx.push);
        clearInterval(timer);
        timer = setInterval(() => void routes.refresh().catch(() => log('accounts', 'check failed')), CHECK_MS).unref();
      },
      stop: () => {
        clearInterval(timer);
        timer = undefined;
        setAccountsPush(undefined);
        useSources(undefined);
      },
    }),
  ],
});
