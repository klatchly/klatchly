import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { api } from './endpoints';
import { findMessage, keys, refreshMessageSoon } from './cache';
import { chatNetwork } from './caps';
import { Composer, useTray } from './Composer';
import { ConvContext, useConv, type Conv } from './convctx';
import { MessageItem, type Row } from './MessageItem';
import { linkify } from './richtext';
import { useT } from './i18n';
import type { Chat, Message, ThreadPage } from './types';

// A thread of a chat with threads (Slack): its root, its replies oldest first, and a composer that replies in it. A
// panel on the right of the conversation on wide screens, the whole screen on narrow ones (styles.css). Rows are the
// conversation's (MessageItem), under its context with `inThread` set: no summary row, no reply quote, no reply
// button. Live replies join it through realtime.ts (mergeThread); what is sent shows as pending until its copy comes.

type Sent = { key: string; text: string; at: number; failed?: boolean };

const ts = (s?: string) => Date.parse(s ?? '') || 0;
const noRetry = () => {};

export function ThreadPanel({ chat, chatID, rootID, onClose }: { chat: Chat | undefined; chatID: string; rootID: string; onClose: () => void }) {
  const t = useT();
  const qc = useQueryClient();
  const conv = useConv();
  const q = useQuery({
    queryKey: keys.thread(chatID, rootID),
    queryFn: () => api.thread(chatID, rootID),
    staleTime: 0,
    // The root, from the conversation's pages, while the thread loads.
    placeholderData: (): ThreadPage | undefined => {
      const root = findMessage(qc, chatID, rootID);
      return root ? { root, items: [], complete: false } : undefined;
    },
  });
  const page = q.data;
  const threadConv: Conv = useMemo(() => ({ ...conv, inThread: rootID }), [conv, rootID]);
  const tray = useTray(chat);
  const [sent, setSent] = useState<Sent[]>([]);

  // A sent reply's pending bubble goes once one of our replies at least as recent is in the thread.
  const items = page?.items;
  useEffect(() => {
    if (!items?.length) return;
    const mine = Math.max(0, ...items.filter((m) => m.isSender).map((m) => ts(m.timestamp)));
    setSent((list) => {
      const left = list.filter((s) => s.failed || mine < s.at - 5000);
      return left.length === list.length ? list : left;
    });
  }, [items]);

  const send = useCallback(
    (text: string, _files: unknown, wire?: string) => {
      const body = (wire ?? text).trim();
      if (!body) return;
      const s: Sent = { key: `t${Date.now()}`, text, at: Date.now() };
      setSent((l) => [...l, s]);
      api.send(chatID, { text: wire ?? text, threadRootID: rootID }).then(
        () => {
          // Its copy usually comes live (realtime.ts); otherwise the thread is read again.
          window.setTimeout(() => {
            setSent((l) => {
              if (l.some((x) => x.key === s.key)) void qc.invalidateQueries({ queryKey: keys.thread(chatID, rootID) });
              return l.filter((x) => x.key !== s.key);
            });
            if (findMessage(qc, chatID, rootID)) refreshMessageSoon(qc, chatID, rootID, 0);
          }, 8000);
        },
        () => setSent((l) => l.map((x) => (x.key === s.key ? { ...x, failed: true } : x))),
      );
    },
    [chatID, rootID, qc],
  );

  // Escape closes the panel (not while a menu or the composer's own popups take it).
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !e.defaultPrevented && !document.querySelector('.menu-backdrop')) onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);

  // The newest reply in view as the thread opens and as replies come.
  const scroller = useRef<HTMLDivElement>(null);
  const count = (items?.length ?? 0) + sent.length;
  useLayoutEffect(() => {
    const el = scroller.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [count, q.isPlaceholderData]);

  const rows = useMemo(() => {
    if (!page) return [] as Row[];
    const list: Message[] = [page.root, ...page.items.filter((m) => m.id !== page.root.id)];
    return list.map((m): Row => ({ kind: 'msg', m }));
  }, [page]);
  const isGroup = chat?.type === 'group';

  return (
    <aside className="thread-panel" data-testid="thread-panel" aria-label={t.conv.thread}>
      <header className="thread-head">
        <span className="thread-title">{t.conv.thread}</span>
        {page && <span className="thread-sub">{t.conv.threadReplies(page.items.length)}</span>}
        <button type="button" className="icon-btn" aria-label={t.conv.threadClose} title={t.conv.threadClose} data-testid="thread-close" onClick={onClose}>
          <svg viewBox="0 0 24 24" width="20" height="20" aria-hidden="true">
            <path d="M6 6l12 12M18 6 6 18" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" />
          </svg>
        </button>
      </header>
      <ConvContext.Provider value={threadConv}>
        <div className="thread-body" ref={scroller} data-testid="thread-body">
          {rows.map((row, i) => (
            <div key={row.kind === 'msg' ? row.m.id : i} className={i === 0 ? 'thread-root' : undefined}>
              <MessageItem row={row} prev={i > 0 ? rows[i - 1] : undefined} isGroup={isGroup} onRetry={noRetry} />
              {i === 0 && <div className="thread-divider" role="separator" />}
            </div>
          ))}
          {q.isError && !page?.items.length && <div className="thread-note error" data-testid="thread-failed">{t.conv.threadFailed}</div>}
          {page && !q.isPlaceholderData && !page.items.length && !sent.length && <div className="thread-note">{t.conv.threadEmpty}</div>}
          {page && !q.isPlaceholderData && !page.complete && <div className="thread-note">{t.conv.threadPartial}</div>}
          {sent.map((s) => (
            <div key={s.key} className="msg-wrap">
              <div className="msg own cont" data-testid="thread-outgoing" data-status={s.failed ? 'failed' : 'pending'}>
                <div className={`bubble ${s.failed ? 'failed' : 'pending'}`}>
                  <div className="text">{linkify(s.text)}</div>
                  <div className="meta">
                    {s.failed ? <span className="status fail">{t.conv.threadSendFailed}</span> : <span className="status" aria-label={t.msg.sending}>◷</span>}
                  </div>
                </div>
              </div>
            </div>
          ))}
        </div>
      </ConvContext.Provider>
      <Composer
        disabled={!!chat?.isReadOnly}
        tray={tray}
        onSend={send}
        draftKey={`${chatID}\n${rootID}`}
        noFiles
        network={chatNetwork(chat)}
        focusKey={rootID}
        onEscape={onClose}
        maxLength={Math.min(20_000, chat?.capabilities?.maxTextLength ?? 20_000)}
        top={<div className="thread-composer-hint">{t.conv.threadPlaceholder}</div>}
      />
    </aside>
  );
}
