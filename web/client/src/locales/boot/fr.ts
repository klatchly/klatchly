import type { BootMessages } from './en.js';

const messages: BootMessages = {
  unlock: 'Déverrouiller',
  register: 'Enregistrer',
  code: 'Code',
  locked: 'Trop d’essais : réessayez plus tard.',
  continueWith: (label: string) => `Continuer avec ${label}`,
  linkWith: (label: string) => `Lier un compte ${label}`,
  providerUnavailable: 'Le fournisseur est injoignable pour le moment. Utilisez une passkey, ou réessayez plus tard.',
  loadFailed: 'Impossible de charger cet écran.',
  retry: 'Réessayer',
  updatePending: 'L’app a été mise à jour. Connectez-vous à Internet une fois pour terminer la mise à jour.',
  appStepUpFor: (device: string) => `Confirmez avec votre passkey que c’est bien vous, pour permettre des changements sensibles depuis « ${device} » pendant 5 minutes.`,
  appStepUpAsked: (seconds: number, ip: string) => `Demandé il y a ${seconds} s depuis ${ip}.`,
  appStepUpOtherNetwork: 'Cette demande vient d’un autre réseau que cette page. Si vous ne venez pas de la faire vous-même depuis votre app, annulez.',
  appStepUpConfirm: 'Confirmer avec une passkey',
  appStepUpCancel: 'Annuler',
  appStepUpFailed: 'Non confirmé. Réessayez.',
  appStepUpExpired: 'Cette demande a expiré ou a déjà servi. Revenez à l’app et recommencez.',
  appStepUpDone: 'Confirmé. Retour à l’app…',
};

export default messages;
