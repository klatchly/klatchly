import { test } from 'node:test';
import assert from 'node:assert/strict';
import { flipTarget, guessLang, retryTarget, sameText, sourceLang } from '../client/fliplang.js';

// The language a double-click / double-tap translates a message into (the back of its bubble): the first reading
// language, the second when the message is already in the first; a guess from the letters and common words.

test('guessLang: scripts, Vietnamese letters, common words; unsure stays undefined', () => {
  assert.equal(guessLang('Anh ơi, mai mình đi ăn phở nhé'), 'vi');
  assert.equal(guessLang('こんにちは、元気ですか'), 'ja', 'kana: Japanese even with kanji');
  assert.equal(guessLang('你好，你今天怎么样'), 'zh');
  assert.equal(guessLang('안녕하세요 반갑습니다'), 'ko');
  assert.equal(guessLang('สวัสดีครับ'), 'th');
  assert.equal(guessLang('Привет, как дела?'), 'ru');
  assert.equal(guessLang('Bonjour, ça va ? On se voit demain'), 'fr');
  assert.equal(guessLang("C'est très bien, merci"), 'fr');
  assert.equal(guessLang('Hello, how are you? I will be there at 5'), 'en');
  assert.equal(guessLang('Hola, ¿qué tal? Estoy muy bien'), 'es');
  assert.equal(guessLang('Danke, ich bin auch da'), 'de');
  assert.equal(guessLang('ok'), undefined, 'too short to tell');
  assert.equal(guessLang('Merci'), undefined, 'one word is not enough');
  assert.equal(guessLang('👍 12:30'), undefined, 'no letters');
  assert.equal(guessLang('Fête à côté'), undefined, 'French accents alone are not Vietnamese');
});

test('flipTarget: the first reading language, the second when the message is already in it', () => {
  assert.equal(flipTarget('Anh ơi, mai mình đi ăn phở nhé', ['fr', 'en']), 'fr');
  assert.equal(flipTarget('Bonjour, ça va ? On se voit demain', ['fr', 'en']), 'en');
  assert.equal(flipTarget('Merci', ['fr', 'en']), 'fr', 'unsure: the first (retryTarget then asks the second)');
  assert.equal(flipTarget('Bonjour, ça va ? On se voit demain', ['fr']), 'fr', 'one language only: that one');
  assert.equal(flipTarget('Hello, how are you? I will be there', ['ja', 'en']), 'ja');
  assert.equal(flipTarget('x', []), 'fr', 'no list: French, the default');
});

test('retryTarget: the other language once the answer is the message itself', () => {
  assert.ok(sameText('Merci !', 'merci'));
  assert.ok(sameText('À demain.', 'à  demain'));
  assert.ok(!sameText('Merci', 'Thanks'));
  assert.ok(!sameText('!!', '?'), 'no letters: never the same');
  assert.equal(retryTarget('Merci !', 'Merci.', 'fr', ['fr', 'en']), 'en');
  assert.equal(retryTarget('Thanks', 'Thanks', 'en', ['fr', 'en']), 'fr', 'a wrong guess the other way round');
  assert.equal(retryTarget('Cảm ơn', 'Merci', 'fr', ['fr', 'en']), undefined, 'translated: no retry');
  assert.equal(retryTarget('Merci', 'Merci', 'fr', ['fr']), undefined, 'one language: nothing else to ask');
});

test('sourceLang: named on the back only when sure, never the target itself', () => {
  assert.equal(sourceLang('Anh ơi, mai mình đi ăn phở nhé', 'fr'), 'vi');
  assert.equal(sourceLang('Merci', 'en'), undefined);
  assert.equal(sourceLang('Bonjour, ça va ? On se voit demain', 'fr'), undefined);
});
