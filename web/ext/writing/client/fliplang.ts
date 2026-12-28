import type { Lang } from '../langs.js';

// Which language a double-click / double-tap translates a message into (the back of its bubble): the first of the
// languages for received messages (Settings → Translation languages, `readLangs`), the second when the message is
// already in the first. The server does not say which language a message is in (its prompt only returns a text
// already in the target unchanged), so the client guesses from the letters (a script, Vietnamese's own letters) and a
// few common words; when it cannot tell, it asks for the first language and, if the answer is the message itself,
// for the second (retryTarget). The same guess names the language on the back ("Translated from Vietnamese") only
// when it is sure. Pure functions, no imports (unit-tested in ../test/fliplang.test.ts).

const SCRIPTS: [Lang, RegExp][] = [
  ['ko', /[\uac00-\ud7af\u1100-\u11ff\u3130-\u318f]/gu],
  ['ja', /[\u3040-\u30ff]/gu],
  ['th', /[\u0e00-\u0e7f]/gu],
  ['ru', /[\u0400-\u04ff]/gu],
];
const HAN = /[\u4e00-\u9fff\u3400-\u4dbf]/gu;
// Letters only Vietnamese writes (French has â ê ô, Portuguese ã õ: not these).
const VIET = /[ăđơưạảấầẩẫậắằẳẵặẹẻẽếềểễệỉịọỏốồổỗộớờởỡợụủứừửữựỳỵỷỹĂĐƠƯẠẢẤẦẨẪẬẮẰẲẴẶẸẺẼẾỀỂỄỆỈỊỌỎỐỒỔỖỘỚỜỞỠỢỤỦỨỪỬỮỰỲỴỶỸ]/u;
const LETTER = /\p{L}/gu;

// A few of each language's most common words (several are shared: only a clear lead counts).
const WORDS: Partial<Record<Lang, ReadonlySet<string>>> = {
  fr: new Set('le la les des est et un une je tu il elle nous vous ils pas que qui pour dans ce ça cest avec sur mais oui non merci bonjour au aux du de en mon ma mes ton ta tes on suis es sont très bien aussi'.split(' ')),
  en: new Set('the and is are you i to of a in it that this for with on my your be have not but what yes no thanks thank hello was do will can im its me we they so just'.split(' ')),
  es: new Set('el la los las es y un una que de en por para con no sí si gracias hola muy pero lo yo tú está estoy qué como'.split(' ')),
  de: new Set('der die das und ist ich du nicht ein eine zu mit auf für ja nein danke hallo es sie wir bin sind auch aber'.split(' ')),
  it: new Set('il la le è e un una che di per non sì grazie ciao sono con ma io tu sei molto bene anche'.split(' ')),
  pt: new Set('o a os as é e um uma que de não sim obrigado obrigada olá para com você eu está muito bem também'.split(' ')),
};
// Letters that point to one Latin-script language.
const HINTS: [Lang, RegExp][] = [
  ['fr', /[çœàèù]/u],
  ['es', /[ñ¿¡]/u],
  ['de', /[ßäöü]/u],
  ['pt', /[ãõ]/u],
];

/** The language a text is most likely in, or undefined when unsure. */
export function guessLang(text: string): Lang | undefined {
  const t = text.normalize('NFC');
  const letters = (t.match(LETTER) ?? []).length;
  if (!letters) return undefined;
  for (const [lang, re] of SCRIPTS) if ((t.match(re) ?? []).length / letters > 0.3) return lang;
  if ((t.match(HAN) ?? []).length / letters > 0.3) return 'zh';
  if (VIET.test(t)) return 'vi';
  const lower = t.toLowerCase();
  const score = new Map<Lang, number>();
  for (const w of lower.replace(/[’']/g, '').split(/[^\p{L}]+/u)) {
    if (!w) continue;
    for (const [lang, set] of Object.entries(WORDS) as [Lang, ReadonlySet<string>][]) if (set.has(w)) score.set(lang, (score.get(lang) ?? 0) + 1);
  }
  for (const [lang, re] of HINTS) if (re.test(lower)) score.set(lang, (score.get(lang) ?? 0) + 1.5);
  const [first, second] = [...score.entries()].sort((a, b) => b[1] - a[1]);
  if (!first || first[1] < 2) return undefined;
  if (second && first[1] < second[1] * 1.5) return undefined;
  return first[0];
}

/** The language a double-tap asks for: the first reading language, the second when the text is already in the first. */
export function flipTarget(text: string, readLangs: readonly Lang[]): Lang {
  const [first = 'fr', second] = readLangs;
  return second && guessLang(text) === first ? second : first;
}

/** Letters and digits only, in lower case: how a translation is compared with its original. */
const norm = (s: string) => s.normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '');

/** Whether a translation is its original (the model returned the message unchanged: it was already in that language). */
export function sameText(a: string, b: string): boolean {
  const x = norm(a);
  return !!x && x === norm(b);
}

/**
 * After a double-tap's answer: the other of the first two reading languages when the answer is the message itself
 * (one retry only: the caller asks once more without retrying), else undefined.
 */
export function retryTarget(original: string, translated: string, target: Lang, readLangs: readonly Lang[]): Lang | undefined {
  if (!sameText(original, translated)) return undefined;
  return readLangs.slice(0, 2).find((l) => l !== target);
}

/** The language the back names as the original's ("Translated from …"): only a sure guess, never the target itself. */
export function sourceLang(text: string, target: Lang): Lang | undefined {
  const g = guessLang(text);
  return g && g !== target ? g : undefined;
}
