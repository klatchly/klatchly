// The signed-out screens (boot.tsx, Auth.tsx: sign-in and enrolment) and the "could not load" line (lazy.tsx), English:
// the reference. The only catalog of the public boot entry: everything else of the interface (server/locales/,
// client/src/locales/<chunk>/) comes with the app's code, once signed in. Its shape defines `BootMessages`; every other
// file of this folder is a language and must match it, and the folder has exactly the languages of server/locales/
// (test/i18n.test.ts): its languages are the ones the boot detects and offers.

import type { Widen } from '../../../../server/locales/en.js';

const messages = {
  unlock: 'Unlock',
  register: 'Register',
  code: 'Code',
  locked: 'Too many attempts: try again later.',
  continueWith: (label: string) => `Continue with ${label}`,
  linkWith: (label: string) => `Link a ${label} account`,
  providerUnavailable: 'The provider cannot be reached right now. Use a passkey, or try again later.',
  loadFailed: 'Could not load this screen.',
  retry: 'Retry',
  // Offline right after an update, before the new version's code could be fetched (boot.tsx).
  updatePending: 'The app was updated. Connect to the internet once to finish the update.',
  // A paired app's step-up (Auth.tsx AppStepUp): a page in the app's browser sheet.
  appStepUpFor: (device: string) => `Confirm with your passkey that it is you, to allow sensitive changes from “${device}” for 5 minutes.`,
  appStepUpAsked: (seconds: number, ip: string) => `Asked ${seconds} s ago from ${ip}.`,
  appStepUpOtherNetwork: 'This request comes from another network than this page. If you did not just ask from your app yourself, cancel.',
  appStepUpConfirm: 'Confirm with a passkey',
  appStepUpCancel: 'Cancel',
  appStepUpFailed: 'Not confirmed. Try again.',
  appStepUpExpired: 'This request has expired or was already used. Go back to the app and try again.',
  appStepUpDone: 'Confirmed. Back to the app…',
};

export type BootMessages = Widen<typeof messages>;
export default messages;
