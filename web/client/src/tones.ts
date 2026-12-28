// A string's hue (avatars' colours) and a group member's tone (their bubbles' colours). No import: the unit tests
// load it alone (test/sendertone.test.ts).

export function hue(s: string): number {
  let h = 0;
  for (let i = 0; i < s.length; i++) h = (h * 31 + s.charCodeAt(i)) >>> 0;
  return h % 360;
}

// Group members' colours: eight tones (styles.css, .msg[data-tone]: a bubble tint, a name colour and a line colour,
// for light and dark), in this order: green, orange, purple, pink, teal, amber, red, lime. No blue: that is the colour
// of our own bubbles. A native client can use the same tones in the same order, so that a member has
// the same colour on every device.
export const SENDER_TONES = 8;
const tonesByList = new WeakMap<object, Map<string, number>>();

/**
 * A group member's tone (0 to 7): the member's place among the chat's participants (sorted by ID, so the same on
 * every device and stable while history loads), which keeps groups of up to 8 members free of repeats. Members
 * missing from a partial list (big groups) fall back to a hash of their ID.
 */
export function senderTone(senderID: string, participants?: { items: { id: string; isSelf?: boolean }[] }): number {
  let byID = participants ? tonesByList.get(participants) : undefined;
  if (participants && !byID) {
    const ids = participants.items.filter((p) => !p.isSelf).map((p) => p.id).sort();
    byID = new Map(ids.map((id, i) => [id, i % SENDER_TONES]));
    tonesByList.set(participants, byID);
  }
  return byID?.get(senderID) ?? hue(senderID) % SENDER_TONES;
}

/**
 * The hue of each tone, in the same order (green, orange, purple, pink, teal, amber, red, lime): for a member drawn in
 * their colour outside a bubble, such as a thread's faces (styles.css .thread-face, --sh).
 */
export const TONE_HUES: readonly number[] = [150, 28, 280, 335, 180, 45, 0, 95];

/** A group member's hue: their tone's (senderTone), so a thread's face matches the member's bubbles. */
export const senderHue = (senderID: string, participants?: { items: { id: string; isSelf?: boolean }[] }): number =>
  TONE_HUES[senderTone(senderID, participants)] ?? 210;
