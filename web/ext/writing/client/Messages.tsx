import { useEffect } from 'react';
import { useLang } from '../../../client/src/sdk';
import type { ConversationSlotProps, MessageMenuSlotProps, MessageSlotProps } from '../../../client/src/sdk';
import { langName } from '../langs';
import { currentLangPrefs, loadNotes, removeNote, useLangPrefs, useNote, usePrefs } from './assist';
import { menuTargets, msgQuickFor } from './msgquick';
import { flipTarget, sourceLang } from './fliplang';
import { hideTranslation, loadTranslations, onBack, translateImage, translateMessage, translationOf, turnBack, turnOverKept, useFace, useTranslation, type Target } from './translations';
import { useT, writingT } from './i18n';

// Writing in the messages: a message's translation on the back of its bubble (a double-click / double-tap, the
// message menu or the one-tap button turn it over), a picture's under the picture, the original of a message we sent
// translated, and the menu entries. Translations are only ever asked by a gesture or a tap: nothing here translates a
// message on its own. Into the user's languages for received messages (Settings).

/** Mounted while a chat is open: its kept translations and originals (server side, so on every device). */
export function WritingConversation({ chatID }: ConversationSlotProps) {
  useEffect(() => {
    loadTranslations(chatID);
    loadNotes(chatID);
  }, [chatID]);
  return null;
}

/** The text we wrote before translating it with the composer's writing help (only we see it). */
function SentOriginal({ chatID, text }: { chatID: string; text?: string }) {
  const t = useT();
  const note = useNote(chatID, text);
  if (!note || !text) return null;
  return (
    <div className="translation sent-original" data-testid="msg-sent-original">
      <div className="translation-head">
        <span>{t.writing.assist.sentOriginal}</span>
        <button type="button" className="translation-close" aria-label={t.writing.assist.hideOriginal} title={t.writing.assist.hideOriginal} onClick={() => removeNote(chatID, text)}>
          ✕
        </button>
      </div>
      <div className="translation-text">{note.original}</div>
    </div>
  );
}

/**
 * Under the text: a picture's translation (asked from its menu), and a text translation that failed (the bubble did
 * not turn: why, Retry, ✕). Never sent.
 */
function TranslationView({ chatID, id }: { chatID: string; id: string }) {
  const t = useT();
  const ui = useLang();
  const w = t.writing.translate;
  const tr = useTranslation(chatID, id);
  useFace(chatID, id);
  if (!tr || (tr.image === undefined && !(tr.status === 'error' && onBack(chatID, id)))) return null;
  return (
    <div className={`translation ${tr.status}`} data-testid="msg-translation" lang={tr.target} aria-live="polite">
      <div className="translation-head">
        <span>{w.label(langName(tr.target, ui))}</span>
        <button type="button" className="translation-close" aria-label={w.hide} title={w.hide} data-testid="translation-close" onClick={() => hideTranslation(chatID, id)}>
          ✕
        </button>
      </div>
      {tr.status === 'loading' ? (
        <div className="translation-text muted">{tr.image !== undefined ? w.reading : w.loading}</div>
      ) : tr.status === 'error' ? (
        <div className="translation-text muted" data-testid="msg-translation-error" data-error={tr.error}>
          {tr.error === 'tooLong' ? w.tooLong : tr.error === 'noText' ? w.noText : tr.error === 'tooLarge' ? w.imageTooLarge : tr.error === 'noImage' ? w.noImage : w.failed}{' '}
          {tr.error === 'failed' && (
            <button
              type="button"
              className="text-btn"
              onClick={() => (tr.image !== undefined ? translateImage(chatID, id, tr.image, tr.target) : translateMessage(chatID, id, tr.target))}
            >
              {t.common.retry}
            </button>
          )}
        </div>
      ) : (
        <div className="translation-text" data-testid="msg-translation-text">{tr.text}</div>
      )}
    </div>
  );
}

const coarse = () => window.matchMedia('(pointer: coarse)').matches;

/**
 * The back of a bubble (extension.ts: MessageFlip): the translation, its own colour, what it was translated from (when
 * the language is sure, else into which) and how to turn it back; a button turns it back too (mouse, keyboard).
 */
export function WritingBack({ chatID, m }: MessageSlotProps & { own: boolean }) {
  const t = useT();
  const ui = useLang();
  const w = t.writing.translate;
  const tr = useTranslation(chatID, m.id);
  if (!tr?.text || tr.image !== undefined) return null;
  const from = sourceLang(m.text ?? '', tr.target);
  const label = from ? w.from(langName(from, ui)) : w.into(langName(tr.target, ui));
  return (
    <div className="tr-face" data-testid="msg-translation" data-target={tr.target}>
      <div className="translation-head tr-head">
        <svg className="tr-mark" viewBox="0 0 24 24" width="13" height="13" aria-hidden="true">
          <path d="M4 5h9M8.5 3v2M11 5c-.8 3.6-3.2 6.4-6.5 8M6.5 8.5c1.2 2 3 3.6 5 4.5M13 21l4-9 4 9M14.4 18h5.2" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" />
        </svg>
        <span>
          {label}
          <span className="tr-hint"> · {coarse() ? w.hintTap : w.hintClick}</span>
        </span>
        <button type="button" className="tr-turn" aria-label={w.showOriginal} title={w.showOriginal} data-testid="translation-close" onClick={() => turnBackSpoken(chatID, m.id)}>
          <svg viewBox="0 0 24 24" width="14" height="14" aria-hidden="true">
            <path d="M4 12a8 8 0 1 0 2.4-5.7M4 4v4h4" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" />
          </svg>
        </button>
      </div>
      <div className="tr-text" lang={tr.target} data-testid="msg-translation-text">
        {tr.text}
      </div>
    </div>
  );
}

// What a screen reader hears when a bubble turns (the face turned away is hidden from it): one polite live region.
let live: HTMLElement | undefined;
function announce(text: string) {
  if (!live) {
    live = document.createElement('div');
    live.setAttribute('aria-live', 'polite');
    live.setAttribute('data-testid', 'flip-announce');
    live.style.cssText = 'position:absolute;width:1px;height:1px;overflow:hidden;clip:rect(0 0 0 0);white-space:nowrap;';
    document.body.append(live);
  }
  live.textContent = '';
  const el = live;
  window.setTimeout(() => (el.textContent = text), 50);
}
const spoken = (text?: string) => text && announce(writingT().translate.spoken(text));

function turnBackSpoken(chatID: string, id: string) {
  turnBack(chatID, id);
  announce(writingT().translate.spokenOriginal);
}

/**
 * The gesture on a bubble (MessageFlip.toggle, through index.tsx): turned over or on its way, back to the original;
 * otherwise over to the translation already here, else one asked into the first reading language (the second when
 * the message is already in the first: fliplang.ts).
 */
export async function toggleFlip(chatID: string, m: { id: string; text?: string }): Promise<void> {
  if (onBack(chatID, m.id)) return turnBackSpoken(chatID, m.id);
  if (turnOverKept(chatID, m.id)) return void spoken(translationOf(chatID, m.id)?.text);
  const { readLangs } = await currentLangPrefs();
  if (onBack(chatID, m.id)) return;
  const original = m.text ?? '';
  void translateMessage(chatID, m.id, flipTarget(original, readLangs), { original, readLangs }).then((r) => {
    if (r?.status === 'done' && onBack(chatID, m.id)) spoken(r.text);
  });
}

/** Under a message's text: a picture's translation or a failed one, and for our own messages the original we translated. */
export function WritingBelow({ chatID, m, own }: MessageSlotProps & { own: boolean }) {
  return (
    <>
      <TranslationView chatID={chatID} id={m.id} />
      {own && <SentOriginal chatID={chatID} text={m.text} />}
    </>
  );
}

/** The chat's one-tap translation for this message, if it gets one (✨ settings, default: the first language). */
function useQuickTarget(chatID: string, m: MessageSlotProps['m']): Target | undefined {
  const prefs = usePrefs(chatID);
  const { readLangs } = useLangPrefs();
  const shown = useTranslation(chatID, m.id);
  // Only while on the bubble's back (or on its way): turned back, the button asks for it again.
  const face = useFace(chatID, m.id);
  return msgQuickFor(m, prefs.msgQuick, face === 'front' && shown?.status !== 'error' ? undefined : shown, readLangs);
}

/** The one-tap action in the hover row of received messages. */
export function WritingActions({ chatID, m }: MessageSlotProps) {
  const t = useT();
  const ui = useLang();
  const target = useQuickTarget(chatID, m);
  if (!target) return null;
  const label = t.writing.menu.translateTo(langName(target, ui));
  return (
    <button type="button" className="icon-btn small msg-quick" aria-label={label} title={label} data-testid="msg-quick" onClick={() => translateSpoken(chatID, m.id, target)}>
      <svg viewBox="0 0 24 24" width="15" height="15" aria-hidden="true">
        <path d="M4 5h9M8.5 3v2M11 5c-.8 3.6-3.2 6.4-6.5 8M6.5 8.5c1.2 2 3 3.6 5 4.5M13 21l4-9 4 9M14.4 18h5.2" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" />
      </svg>
      <span>{target.toUpperCase()}</span>
    </button>
  );
}

/** A translation asked from the menu or the one-tap button: the bubble turns once it is here (and says so). */
function translateSpoken(chatID: string, id: string, target: Target) {
  void translateMessage(chatID, id, target).then((r) => {
    if (r?.status === 'done' && onBack(chatID, id)) spoken(r.text);
  });
}

/**
 * Message menu entries: Show the original / Show the translation (the double-tap's turn, for a mouse, a keyboard or
 * a screen reader), then Translate to <each language for received messages> (see menuTargets); on a picture,
 * Translate the picture to <each language> (its text, and its caption with it).
 */
export function WritingMenuEntries({ chatID, m, place, anchored, media, image, close }: MessageMenuSlotProps) {
  const t = useT();
  const ui = useLang();
  const { readLangs } = useLangPrefs();
  const quick = useQuickTarget(chatID, m);
  const face = useFace(chatID, m.id);
  const tr = useTranslation(chatID, m.id);
  const turn =
    place === 'text' && image === undefined && (face === 'back' || (tr?.status === 'done' && tr.image === undefined)) ? (
      <li key="turn">
        <button
          type="button"
          data-testid={face === 'back' ? 'menu-show-original' : 'menu-show-translation'}
          onClick={() => {
            close();
            void toggleFlip(chatID, m);
          }}
        >
          {face === 'back' ? t.writing.translate.showOriginal : t.writing.translate.showTranslation}
        </button>
      </li>
    ) : null;
  if (image !== undefined) {
    if (place !== 'text') return null;
    return readLangs.map((target) => (
      <li key={target}>
        <button
          type="button"
          data-testid={`menu-translate-image-${target}`}
          onClick={() => {
            close();
            translateImage(chatID, m.id, image, target);
          }}
        >
          {t.writing.menu.translateImageTo(langName(target, ui))}
        </button>
      </li>
    ));
  }
  return [
    turn,
    ...menuTargets(place, anchored, media, quick, readLangs).map((target) => (
      <li key={target}>
        <button
          type="button"
          data-testid={`menu-translate-${target}`}
          className=""
          onClick={() => {
            close();
            translateSpoken(chatID, m.id, target);
          }}
        >
          {t.writing.menu.translateTo(langName(target, ui))}
        </button>
      </li>
    )),
  ];
}
