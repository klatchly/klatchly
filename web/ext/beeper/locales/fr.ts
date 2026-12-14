import type { BeeperAbout, BeeperMatrix, BeeperStatus } from './en.js';

export const about = {
  name: 'Beeper (API Desktop)',
  description: 'Vos discussions par l’API Beeper Desktop (Beeper Server ou l’app Desktop) : la source par défaut.',
} satisfies BeeperAbout;

export const discreetNote =
  'Lue discrètement, une discussion reste non lue dans les autres apps Beeper. Répondre marque tous ses messages précédents comme lus.';

export const matrix = {
  joinOpen: 'Rejoindre un salon Matrix',
  joinField: 'Adresse du salon ou lien matrix.to',
  joinPlaceholder: '#salon:serveur ou un lien matrix.to',
  join: 'Rejoindre',
  joining: 'Un instant…',
  joinHint: 'Vous rejoignez avec votre compte Beeper : les membres du salon le voient. Un salon rejoint est mis en sourdine.',
  badTarget: 'Ce n’est pas une adresse de salon. Utilisez #salon:serveur, !id:serveur ou un lien matrix.to.',
  notReady: 'Salon rejoint. Il apparaît dans vos discussions dans un instant.',
  errForbidden: 'Ce salon est sur invitation, ou vous en êtes banni.',
  errNotFound: 'Aucun salon n’a cette adresse.',
  errRate: 'Trop de tentatives. Réessayez dans quelques minutes.',
  errUnavailable: 'Ce serveur Beeper ne permet pas à Klatchly de rejoindre des salons. Rejoignez-le depuis une app Beeper : il apparaîtra ensuite ici.',
  errRefused: 'Le serveur a refusé de rejoindre ce salon.',
  errGeneric: 'Impossible de rejoindre le salon. Réessayez.',
  linkTitle: 'Salon Matrix',
  linkBody: (room: string) => `Rejoindre ${room} avec votre compte Beeper ? Ses membres verront que vous l’avez rejoint. Il sera mis en sourdine.`,
  linkBodyId: 'Rejoindre ce salon Matrix avec votre compte Beeper ? Ses membres verront que vous l’avez rejoint. Il sera mis en sourdine.',
  linkChecking: 'Vérification…',
  linkBrowser: 'Ouvrir dans le navigateur',
  leave: 'Quitter le salon',
  leaveTitle: (title: string) => `Quitter ${title} ?`,
  leaveBody: 'Vous quittez ce salon Matrix sur tous vos appareils. Pour revenir, il faudra le rejoindre à nouveau (ou y être invité).',
  leaving: 'Départ…',
  left: 'Salon quitté',
  errLeave: 'Impossible de quitter le salon. Réessayez.',
  errLeaveUnavailable: 'Ce serveur Beeper ne permet pas à Klatchly de quitter des salons. Quittez-le depuis une app Beeper.',
} satisfies BeeperMatrix;

export const status = {
  settingsTitle: 'Beeper',
  banner: {
    'signed-out': 'Beeper est déconnecté : aucun nouveau message n’arrive.',
    'token-rejected': 'Beeper n’accepte plus le jeton de Klatchly.',
    'needs-verification': 'En attente de la vérification de l’appareil.',
    'needs-secrets': 'Beeper a besoin de ses clés de chiffrement (vérification).',
    down: 'beeper-server est injoignable.',
    otherAccount: (user: string) => `beeper-server est maintenant connecté à un AUTRE compte (${user}) : à corriger depuis le terminal (docs).`,
    fix: 'Réparer',
    open: 'Ouvrir',
  },
  push: {
    title: 'Klatchly · Beeper',
    unwell: {
      'signed-out': 'Beeper est déconnecté : aucun nouveau message n’arrive. Reconnectez-le dans Réglages → Beeper.',
      'token-rejected': 'Beeper refuse le jeton de Klatchly : les messages n’arrivent plus. Voir Réglages → Beeper.',
      'needs-verification': 'Beeper attend la vérification de son appareil. Ouvrez Réglages → Beeper.',
      'needs-secrets': 'Beeper a besoin de ses clés de chiffrement : vérifiez-le dans Réglages → Beeper.',
      down: 'beeper-server ne répond plus depuis quelques minutes.',
    },
    reminderPrefix: 'Toujours : ',
    recovered: 'Beeper fonctionne de nouveau.',
    signedIn: (user: string, device: string) => `Beeper a été connecté depuis Klatchly (${user}, appareil ${device}). Ce n’est pas vous ? Voir Réglages → Beeper.`,
    otherAccount: (user: string) => `beeper-server a été connecté à un AUTRE compte (${user}). Klatchly ne l’utilise pas : à corriger depuis le terminal.`,
    unexpectedAccount: (user: string, expected: string) =>
      `Klatchly lit maintenant beeper-server en tant que ${user}, et non ${expected} attendu. Si c’est voulu, confirmez-le depuis le terminal (cli.js beeper reset-identity).`,
  },
} satisfies BeeperStatus;
