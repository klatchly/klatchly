// Inserting into the composer's field (the emoji picker): pure, so that it is tested in node (test/insert.test.ts).

/** `text` with `piece` in place of [start, end) (the selection, clamped to the text), and the caret right after it. */
export function insertAt(text: string, start: number, end: number, piece: string): { text: string; caret: number } {
  const a = Math.max(0, Math.min(start, end, text.length));
  const b = Math.max(a, Math.min(Math.max(start, end), text.length));
  return { text: text.slice(0, a) + piece + text.slice(b), caret: a + piece.length };
}
