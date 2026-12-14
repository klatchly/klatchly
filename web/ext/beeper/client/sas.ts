// The emojis of a Matrix short authentication string (SAS) as beeper-server gives them (sas.emojis: one string),
// split into graphemes, each with its name in the user's language: a copy of the Matrix specification's table of the
// 64 SAS emojis (its names, English and French). An emoji outside the table is shown without a name.

const TABLE: readonly [string, string, string][] = [
  ['🐶', 'Dog', 'Chien'],
  ['🐱', 'Cat', 'Chat'],
  ['🦁', 'Lion', 'Lion'],
  ['🐎', 'Horse', 'Cheval'],
  ['🦄', 'Unicorn', 'Licorne'],
  ['🐷', 'Pig', 'Cochon'],
  ['🐘', 'Elephant', 'Éléphant'],
  ['🐰', 'Rabbit', 'Lapin'],
  ['🐼', 'Panda', 'Panda'],
  ['🐓', 'Rooster', 'Coq'],
  ['🐧', 'Penguin', 'Manchot'],
  ['🐢', 'Turtle', 'Tortue'],
  ['🐟', 'Fish', 'Poisson'],
  ['🐙', 'Octopus', 'Poulpe'],
  ['🦋', 'Butterfly', 'Papillon'],
  ['🌷', 'Flower', 'Fleur'],
  ['🌳', 'Tree', 'Arbre'],
  ['🌵', 'Cactus', 'Cactus'],
  ['🍄', 'Mushroom', 'Champignon'],
  ['🌏', 'Globe', 'Globe'],
  ['🌙', 'Moon', 'Lune'],
  ['☁️', 'Cloud', 'Nuage'],
  ['🔥', 'Fire', 'Feu'],
  ['🍌', 'Banana', 'Banane'],
  ['🍎', 'Apple', 'Pomme'],
  ['🍓', 'Strawberry', 'Fraise'],
  ['🌽', 'Corn', 'Maïs'],
  ['🍕', 'Pizza', 'Pizza'],
  ['🎂', 'Cake', 'Gâteau'],
  ['❤️', 'Heart', 'Cœur'],
  ['😀', 'Smiley', 'Smiley'],
  ['🤖', 'Robot', 'Robot'],
  ['🎩', 'Hat', 'Chapeau'],
  ['👓', 'Glasses', 'Lunettes'],
  ['🔧', 'Spanner', 'Clé à molette'],
  ['🎅', 'Santa', 'Père Noël'],
  ['👍', 'Thumbs Up', 'Pouce levé'],
  ['☂️', 'Umbrella', 'Parapluie'],
  ['⌛', 'Hourglass', 'Sablier'],
  ['⏰', 'Clock', 'Réveil'],
  ['🎁', 'Gift', 'Cadeau'],
  ['💡', 'Light Bulb', 'Ampoule'],
  ['📕', 'Book', 'Livre'],
  ['✏️', 'Pencil', 'Crayon'],
  ['📎', 'Paperclip', 'Trombone'],
  ['✂️', 'Scissors', 'Ciseaux'],
  ['🔒', 'Lock', 'Cadenas'],
  ['🔑', 'Key', 'Clé'],
  ['🔨', 'Hammer', 'Marteau'],
  ['☎️', 'Telephone', 'Téléphone'],
  ['🏁', 'Flag', 'Drapeau'],
  ['🚂', 'Train', 'Train'],
  ['🚲', 'Bicycle', 'Vélo'],
  ['✈️', 'Aeroplane', 'Avion'],
  ['🚀', 'Rocket', 'Fusée'],
  ['🏆', 'Trophy', 'Trophée'],
  ['⚽', 'Ball', 'Ballon'],
  ['🎸', 'Guitar', 'Guitare'],
  ['🎺', 'Trumpet', 'Trompette'],
  ['🔔', 'Bell', 'Cloche'],
  ['⚓', 'Anchor', 'Ancre'],
  ['🎧', 'Headphones', 'Casque audio'],
  ['📁', 'Folder', 'Dossier'],
  ['📌', 'Pin', 'Punaise'],
];

// Compared without variation selectors: '☁' and '☁️' are the same emoji.
const bare = (s: string) => s.replace(/️/g, '');
const byEmoji = new Map(TABLE.map(([e, en, fr]) => [bare(e), { en, fr }]));

export interface SasEmoji {
  emoji: string;
  name?: string;
}

/** sas.emojis split into its emojis (graphemes; spaces and separators dropped), named in `lang` (English otherwise). */
export function sasEmojis(text: string, lang: string): SasEmoji[] {
  const seg = new Intl.Segmenter(undefined, { granularity: 'grapheme' });
  const out: SasEmoji[] = [];
  for (const { segment } of seg.segment(text)) {
    if (!segment.trim() || /^[,;|·.-]+$/.test(segment)) continue;
    const names = byEmoji.get(bare(segment));
    out.push({ emoji: segment, ...(names ? { name: lang.startsWith('fr') ? names.fr : names.en } : {}) });
  }
  return out;
}

/** The 64 emojis of the table, in its order (tests). */
export const SAS_TABLE_SIZE = TABLE.length;
