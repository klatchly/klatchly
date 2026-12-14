import type { EmojiWords } from './locales/emoji/en';
import { normEmoji } from './reactions';

// Small built-in emoji set for the emoji picker (reactions, and the composer on desktop; no third-party picker, no
// network fetch), with search words
// for the common ones in every language of locales/emoji/. Networks that restrict reactions publish their own list
// (capabilities.allowedReactions): the picker then only offers those.

export type CategoryId = 'smileys' | 'people' | 'hearts' | 'nature' | 'food' | 'activities' | 'objects' | 'symbols';
const CATEGORY_IDS: CategoryId[] = ['smileys', 'people', 'hearts', 'nature', 'food', 'activities', 'objects', 'symbols'];

const sets: [string, string][] = [
  ['😀', '😀 😃 😄 😁 😆 😅 🤣 😂 🙂 🙃 😉 😊 😇 🥰 😍 🤩 😘 😗 😚 😙 🥲 😋 😛 😜 🤪 😝 🤑 🤗 🤭 🤫 🤔 🤐 🤨 😐 😑 😶 😏 😒 🙄 😬 😮‍💨 🤥 😌 😔 😪 🤤 😴 😷 🤒 🤕 🤢 🤮 🤧 🥵 🥶 🥴 😵 🤯 🤠 🥳 🥸 😎 🤓 🧐 😕 😟 🙁 😮 😯 😲 😳 🥺 🥹 😦 😧 😨 😰 😥 😢 😭 😱 😖 😣 😞 😓 😩 😫 🥱 😤 😡 😠 🤬 😈 👿 💀 💩 🤡 👻 👽 🤖 😺 😸 😹 😻 😼 😽 🙀 😿 😾'],
  ['👍', '👍 👎 👌 🤌 🤏 ✌️ 🤞 🫰 🤟 🤘 🤙 👈 👉 👆 👇 ☝️ 👋 🤚 🖐️ ✋ 🖖 👏 🙌 🫶 👐 🤲 🤝 🙏 ✍️ 💅 💪 🦾 👀 👁️ 👅 👄 🫦 🧠 🫀 🙈 🙉 🙊 🤷 🤷‍♂️ 🤷‍♀️ 🙋 🙇 🤦 💁 🙆 🙅 🧑‍💻 👶 🧒 👦 👧 🧑 👨 👩 🧓 👴 👵 🎅 🤶'],
  ['❤️', '❤️ 🧡 💛 💚 💙 💜 🖤 🤍 🤎 💔 ❤️‍🔥 ❤️‍🩹 ❣️ 💕 💞 💓 💗 💖 💘 💝 💟 💌 💋 💯 💢 💥 💫 💦 💨 🕳️ 💬 💭 💤'],
  ['🐶', '🐶 🐱 🐭 🐹 🐰 🦊 🐻 🐼 🐨 🐯 🦁 🐮 🐷 🐸 🐵 🐔 🐧 🐦 🐤 🦆 🦅 🦉 🐺 🐗 🐴 🦄 🐝 🐛 🦋 🐌 🐞 🐢 🐍 🐙 🦀 🐠 🐬 🐳 🦈 🐊 🐘 🦒 🐕 🐈 🌵 🎄 🌲 🌳 🌴 🌱 🌿 🍀 🍁 🍂 🌷 🌹 🌺 🌸 🌼 🌻 🌞 🌝 🌚 🌙 ⭐ 🌟 ✨ ⚡ 🔥 🌈 ☀️ ⛅ ☁️ 🌧️ ⛈️ ❄️ ☃️ 🌊'],
  ['🍕', '🍏 🍎 🍐 🍊 🍋 🍌 🍉 🍇 🍓 🫐 🍒 🍑 🥭 🍍 🥥 🥝 🍅 🥑 🍆 🥦 🥕 🌽 🌶️ 🥐 🍞 🥖 🧀 🥚 🍳 🥓 🥩 🍗 🍖 🌭 🍔 🍟 🍕 🥪 🌮 🌯 🥗 🍝 🍜 🍲 🍛 🍣 🍱 🥟 🍤 🍙 🍚 🍘 🍥 🍢 🍡 🍧 🍨 🍦 🥧 🧁 🍰 🎂 🍮 🍭 🍬 🍫 🍿 🍩 🍪 🥛 ☕ 🍵 🧃 🥤 🍺 🍻 🥂 🍷 🥃 🍸 🍹 🍾'],
  ['⚽', '⚽ 🏀 🏈 ⚾ 🎾 🏐 🏉 🎱 🏓 🏸 🥊 🥋 ⛳ 🎣 🎿 🏂 🏋️ 🚴 🏊 🏄 🧘 🏆 🥇 🥈 🥉 🏅 🎖️ 🎫 🎟️ 🎭 🎨 🎬 🎤 🎧 🎼 🎹 🥁 🎷 🎺 🎸 🎻 🎲 🎯 🎳 🎮 🧩 🎉 🎊 🎈 🎁 🎀 🪅 🚗 🚕 🚌 🚓 🚑 🚒 🚲 🛵 🏍️ ✈️ 🚀 🛸 🚁 ⛵ 🚢 🏠 🏡 🏢 🏰 🗼 🗽 ⛩️ 🗻 🏝️ 🏖️'],
  ['💡', '⌚ 📱 💻 ⌨️ 🖥️ 🖨️ 🖱️ 💾 📷 📹 🎥 📞 ☎️ 📺 📻 ⏰ ⌛ ⏳ 🔋 🔌 💡 🔦 🕯️ 💸 💵 💶 💰 💳 💎 ⚖️ 🔧 🔨 🛠️ ⚙️ 🔫 💣 🔪 🛡️ 🔮 💊 💉 🩹 🧬 🔬 🔭 🧹 🧺 🧻 🚽 🛁 🔑 🗝️ 🚪 🛏️ 🛋️ 🎁 ✉️ 📦 📝 📎 📌 📍 ✂️ 🖊️ ✏️ 🔍 🔒 🔓'],
  ['✅', '✅ ☑️ ✔️ ❌ ❎ ➕ ➖ ➗ ✖️ ❓ ❔ ❕ ❗ ‼️ ⁉️ 💲 ♻️ ⚠️ 🚫 ⛔ 📛 🔞 💤 🆗 🆒 🆕 🆓 🆙 🆘 🔝 🔜 ▶️ ⏸️ ⏹️ ⏺️ ⏭️ ⏮️ 🔀 🔁 🔂 🔄 ℹ️ 🔤 #️⃣ *️⃣ 0️⃣ 1️⃣ 2️⃣ 3️⃣ 4️⃣ 5️⃣ 6️⃣ 7️⃣ 8️⃣ 9️⃣ 🔟 🔴 🟠 🟡 🟢 🔵 🟣 ⚫ ⚪ 🟥 🟩 🟦 ⬛ ⬜ 🔶 🔷 🏳️ 🏴 🏁 🚩 🏳️‍🌈 🇫🇷 🇯🇵 🇪🇺 🇬🇧 🇺🇸'],
];


export const CATEGORIES: { icon: string; id: CategoryId; emoji: string[] }[] = sets.map(([icon, list], i) => ({ icon, id: CATEGORY_IDS[i]!, emoji: list.split(' ') }));

// Search words, one file per language (locales/emoji/<code>.ts): all of them are searched.
const WORDS = Object.values(import.meta.glob<{ default: EmojiWords }>('./locales/emoji/*.ts', { eager: true })).map((m) => m.default);

// Accent- and case-insensitive words ("coeur" finds "cœur", "e" finds "é").
const fold = (s: string) => s.normalize('NFD').replace(/\p{M}/gu, '').replace(/œ/g, 'oe').toLowerCase();

// Per emoji: its names (one line of words per language), and its category's words in every language.
let index: Map<string, { names: string[]; category: string }> | undefined;
function words(e: string): { names: string[]; category: string } {
  if (!index) {
    index = new Map();
    const entry = (key: string) => index!.get(key) ?? (index!.set(key, { names: [], category: '' }), index!.get(key)!);
    for (const lang of WORDS)
      for (const line of lang.names.split('\n')) {
        const sp = line.indexOf(' ');
        if (sp > 0) {
          const en = entry(normEmoji(line.slice(0, sp)));
          en.names.push(fold(line.slice(sp + 1)));
        }
      }
    for (const c of CATEGORIES) {
      const w = fold(WORDS.map((lang) => lang.categories[c.id]).join(' '));
      for (const em of c.emoji) {
        const en = entry(normEmoji(em));
        en.category = `${en.category} ${w}`.trim();
      }
    }
  }
  return index.get(normEmoji(e)) ?? { names: [], category: '' };
}

/**
 * Emoji of `pool` whose words in any language (or its category's) start with every word of the query, best first:
 * a query word that is a whole word of the emoji's names ("coeur": ❤️ before 🥰), then the emoji's own names, then
 * its category only; the pool's order otherwise.
 */
export function searchEmoji(query: string, pool: string[]): string[] {
  const q = fold(query).split(/\s+/).filter(Boolean);
  if (!q.length) return pool;
  const ranked: { e: string; rank: number; at: number; i: number }[] = [];
  pool.forEach((e, i) => {
    const { names, category } = words(e);
    const own = ` ${names.join(' ')}`;
    const all = `${own} ${category}`;
    if (!q.every((t) => all.includes(` ${t}`))) return;
    // Where a query word is a whole word of a name (in its language's line): the earlier, the more it is what the
    // emoji is.
    const at = Math.min(Infinity, ...names.flatMap((line) => q.map((t) => line.split(' ').indexOf(t))).filter((n) => n >= 0));
    const rank = at < Infinity ? 0 : q.every((t) => own.includes(` ${t}`)) ? 1 : 2;
    ranked.push({ e, rank, at, i });
  });
  return ranked.sort((a, b) => a.rank - b.rank || a.at - b.at || a.i - b.i).map((r) => r.e);
}

/** Every emoji of the built-in set, in category order (search when the network has no list). */
export const ALL_EMOJI: string[] = CATEGORIES.flatMap((c) => c.emoji);

// Emoji recently inserted from the composer's picker, per device (separate from the recent reactions: what one types
// is not what one reacts with). localStorage may be unavailable (private mode, blocked storage).
const RECENT_KEY = 'emoji.recent';
const RECENT_MAX = 24;
export function recentEmoji(): string[] {
  try {
    const v = JSON.parse(localStorage.getItem(RECENT_KEY) ?? '[]') as unknown;
    return Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string' && x.length <= 32).slice(0, RECENT_MAX) : [];
  } catch {
    return [];
  }
}
export function rememberEmoji(e: string): void {
  try {
    const next = [e, ...recentEmoji().filter((x) => normEmoji(x) !== normEmoji(e))].slice(0, RECENT_MAX);
    localStorage.setItem(RECENT_KEY, JSON.stringify(next));
  } catch {
    // not kept on this device
  }
}
