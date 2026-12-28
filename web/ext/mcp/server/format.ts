// What an agent writes, shaped for the chat it goes to: agents write Markdown; the chat's network displays only some of
// it (ChatInfo.formatting, the composer's own reading: 2 = displayed; null = all of it). The rest is turned into text
// the way the ✨ rewrites are told to (ext/writing formatRule): a heading a line of its own (in bold where bold shows),
// a list item a "• " line, a quote in quotation marks, a link "text (url)", and marks that would show as typed removed.
// Inline code spans are never rewritten inside, and a backslash-escaped mark (\*, \_, \~, \`) is a literal
// character. Pure, tested.

export type Formatting = Readonly<Record<string, number>> | null;

const shows = (f: Formatting, k: string) => f === null || (f[k] ?? 0) >= 2;

/** Whether the network shows any formatting at all. */
export const showsAny = (f: Formatting) => f === null || Object.values(f).some((v) => v >= 2);

/** The features shown, for the agent (get_chat): names as the composer uses them. */
export function shownFeatures(f: Formatting): string[] {
  const all = ['bold', 'italic', 'strikethrough', 'inline_code', 'code_block', 'blockquote', 'headers', 'inline_link'];
  return all.filter((k) => shows(f, k));
}

/** The text an agent wrote, as the chat displays it. */
export function shapeForChat(text: string, f: Formatting): string {
  const lines = text.replace(/\r\n?/g, '\n').split('\n');
  const out: string[] = [];
  let fence = false;
  for (const raw of lines) {
    if (/^\s*```/.test(raw)) {
      fence = !fence;
      if (shows(f, 'code_block')) out.push(raw);
      continue;
    }
    if (fence) {
      out.push(raw);
      continue;
    }
    let line = raw;
    // Headings.
    const h = /^\s{0,3}#{1,6}\s+(.*)$/.exec(line);
    if (h && !shows(f, 'headers')) line = shows(f, 'bold') ? `**${h[1]!.replace(/\*\*/g, '')}**` : h[1]!;
    // List items: "• " everywhere (Markdown lists show badly on most networks), numbers kept.
    line = line.replace(/^(\s*)[-*+]\s+/, (_, sp: string) => `${sp.length >= 2 ? '   ' : ''}• `);
    // Quotes.
    if (!shows(f, 'blockquote')) line = line.replace(/^\s*>\s?(.*)$/, (_, q: string) => (q ? `“${q}”` : ''));
    out.push(inline(line, f));
  }
  return out.join('\n').replace(/\n{3,}/g, '\n\n').trim();
}

/** Placeholders for what the mark rules must not touch (private-use characters; the two delimiters are removed from the agent's text first). */
const HOLD = (i: number) => `\uE000${String.fromCharCode(0xe100 + i)}\uE001`;
const HELD = /\uE000([\uE100-\uF8FF])\uE001/g;

function inline(s: string, f: Formatting): string {
  const held: string[] = [];
  const hold = (v: string) => {
    held.push(v);
    return HOLD(held.length - 1);
  };
  // Backslash-escaped marks are literal characters, never marks: kept escaped where Markdown is read, bare elsewhere.
  let line = s.replace(/[\uE000\uE001]/g, '').replace(/\\([\\`*_~])/g, (_, ch: string) => hold(showsAny(f) ? `\\${ch}` : ch));
  // Inline code: its content is never rewritten (kept with its backticks where code shows, bare elsewhere).
  line = line.replace(/`([^`\n]+)`/g, (m, code: string) => hold(shows(f, 'inline_code') ? m : code));
  if (!shows(f, 'inline_link')) line = line.replace(/\[([^\]\n]+)\]\(((?:https?:|mailto:)[^)\s]+)\)/g, (_, t: string, u: string) => (t === u ? u : `${t} (${u.replace(/^mailto:/, '')})`));
  if (!shows(f, 'bold')) line = line.replace(/\*\*([^*\n]+)\*\*/g, '$1').replace(/__([^_\n]+)__/g, '$1');
  if (!shows(f, 'strikethrough')) line = line.replace(/~~([^~\n]+)~~/g, '$1');
  if (!shows(f, 'italic')) line = line.replace(/(^|[^\p{L}\p{N}_*])\*([^*\s][^*\n]*?)\*(?![\p{L}\p{N}*])/gu, '$1$2').replace(/(^|[^\p{L}\p{N}_])_([^_\s][^_\n]*?)_(?![\p{L}\p{N}_])/gu, '$1$2');
  else line = line.replace(/(^|[^\p{L}\p{N}_*])\*([^*\s][^*\n]*?)\*(?![\p{L}\p{N}*])/gu, '$1_$2_');
  return line.replace(HELD, (_, k: string) => held[k.charCodeAt(0) - 0xe100] ?? '');
}
