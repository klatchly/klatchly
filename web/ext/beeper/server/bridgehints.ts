// What Klatchly knows of a few bridges' sign-in, by bridge type (Desktop API Bridge.type): what the user does on the
// phone, how long a QR code lives, and the bridges whose sign-in is a browser's (cookies), which Klatchly cannot show
// (the user reconnects those in a Beeper app). Isolated here: everything else about signing in is generic (login.ts,
// the core's ConnectorShape.login). A bridge not listed gets no hint and the generic page.

export interface BridgeHint {
  /** What to do on the phone, by language code. */
  hint?: Readonly<Record<string, string>>;
  /** How long a QR code lives (seconds), when known. */
  codeLifetime?: number;
  /** Its sign-in needs a browser's cookies: not from Klatchly. */
  cookies?: true;
}

const HINTS: Readonly<Record<string, BridgeHint>> = {
  signal: {
    hint: {
      en: 'On your phone: Signal → Settings → Linked devices → “+” (Link new device), then scan this code. It expires after about a minute.',
      fr: 'Sur le téléphone : Signal → Réglages → Appareils liés → « + » (Lier un nouvel appareil), puis scannez ce code. Il expire au bout d’une minute environ.',
    },
    codeLifetime: 60,
  },
  whatsapp: {
    hint: {
      en: 'On your phone: WhatsApp → Settings → Linked devices → Link a device, then scan this code.',
      fr: 'Sur le téléphone : WhatsApp → Réglages → Appareils connectés → Connecter un appareil, puis scannez ce code.',
    },
    codeLifetime: 60,
  },
  telegram: {
    hint: {
      en: 'On your phone: Telegram → Settings → Devices → Link Desktop Device, then scan this code.',
      fr: 'Sur le téléphone : Telegram → Réglages → Appareils → Connecter un appareil, puis scannez ce code.',
    },
  },
  // A browser sign-in (cookies): reconnected in a Beeper app.
  instagramgo: { cookies: true },
  facebookgo: { cookies: true },
  meta: { cookies: true },
  linkedin: { cookies: true },
  twitter: { cookies: true },
};

/** What is known of a bridge type's sign-in (nothing: the generic page). */
export const bridgeHint = (type: string | undefined): BridgeHint => (type ? (HINTS[type.toLowerCase()] ?? {}) : {});
