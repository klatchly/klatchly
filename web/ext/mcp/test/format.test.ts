import { test } from 'node:test';
import assert from 'node:assert/strict';
import { shapeForChat, shownFeatures, showsAny } from '../server/format.js';

// What an agent writes (Markdown), shaped for the chat it goes to (ChatInfo.formatting): kept where the network shows
// it, turned into plain text where it does not, the way the ✨ rewrites are told to.

const md = ['# Plan', '', 'Hi **Sam**, see _this_ and ~~that~~:', '- one `code`', '- [the doc](https://example.com/doc)', '> quoted', '```', 'x = 1', '```'].join('\n');

test('WhatsApp-like (bold, italic, strike, code, quotes; no headers or links): headings bold, links spelled out', () => {
  const f = { bold: 2, italic: 2, strikethrough: 2, inline_code: 2, code_block: 2, blockquote: 2, headers: 0, inline_link: 0 };
  assert.equal(shapeForChat(md, f), ['**Plan**', '', 'Hi **Sam**, see _this_ and ~~that~~:', '• one `code`', '• the doc (https://example.com/doc)', '> quoted', '```', 'x = 1', '```'].join('\n'));
  assert.deepEqual(shownFeatures(f), ['bold', 'italic', 'strikethrough', 'inline_code', 'code_block', 'blockquote']);
});

test('no formatting ({}: Instagram, LINE, an unknown chat): plain text, nothing typed shows as marks', () => {
  assert.equal(shapeForChat(md, {}), ['Plan', '', 'Hi Sam, see this and that:', '• one code', '• the doc (https://example.com/doc)', '“quoted”', 'x = 1'].join('\n'));
  assert.equal(showsAny({}), false);
  assert.deepEqual(shownFeatures({}), []);
});

test('null (all the Markdown: native Matrix chats): as written, lists as bullets; *italic* written as _italic_', () => {
  assert.equal(shapeForChat('**a** *b*\n* item\n[x](https://x.y)', null), '**a** _b_\n• item\n[x](https://x.y)');
  assert.equal(showsAny(null), true);
});

test('Zalo-like (bold, italic, strike; its connector converts them): the rest plain, a bare link as the address', () => {
  const f = { bold: 2, italic: 2, strikethrough: 2, inline_code: 0, code_block: 0, blockquote: 0, headers: 0, inline_link: 0 };
  assert.equal(shapeForChat('## Hi\n**ok** `x` [https://a.b](https://a.b)', f), '**Hi**\n**ok** x https://a.b');
  // Words with underscores and lone asterisks are left alone.
  assert.equal(shapeForChat('snake_case_name 2 * 3', {}), 'snake_case_name 2 * 3');
  // Line endings normalised, runs of blank lines folded.
  assert.equal(shapeForChat('a\r\n\r\n\r\n\r\nb', {}), 'a\n\nb');
});

test('inline code is never rewritten inside; backslash-escaped marks stay literal', () => {
  const wa = { bold: 2, italic: 2, strikethrough: 2, inline_code: 2, code_block: 2 };
  // Code shows: kept exactly, marks and links inside untouched.
  assert.equal(shapeForChat('run `a *b* c` and `x__y__z` *now*', wa), 'run `a *b* c` and `x__y__z` _now_');
  assert.equal(shapeForChat('see `[doc](https://a.b)`', wa), 'see `[doc](https://a.b)`');
  // Code does not show: backticks removed, the content still as written.
  assert.equal(shapeForChat('run `**not bold**` and **bold**', {}), 'run **not bold** and bold');
  // Escaped marks: never taken as marks; kept escaped where Markdown is read, bare where nothing is.
  assert.equal(shapeForChat('2 \\* 3 \\* 4 and \\*not italic\\*', wa), '2 \\* 3 \\* 4 and \\*not italic\\*');
  assert.equal(shapeForChat('\\*\\*not bold\\*\\* \\_x\\_ \\~~y\\~~', {}), '**not bold** _x_ ~~y~~');
  assert.equal(shapeForChat('a \\` b', {}), 'a ` b');
  // The placeholders' delimiters typed by an agent cannot forge a held piece.
  assert.equal(shapeForChat('xy `c`', {}), 'xy c');
});
