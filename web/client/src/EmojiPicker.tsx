import { useState, type KeyboardEvent as ReactKeyboardEvent } from 'react';
import { ALL_EMOJI, CATEGORIES, searchEmoji } from './emoji';
import { useT } from './i18n';

/** Arrow keys move between the emoji buttons of a grid (rows computed from the layout). */
function gridKeys(e: ReactKeyboardEvent<HTMLDivElement>) {
  const keys = ['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown', 'Home', 'End'];
  if (!keys.includes(e.key)) return;
  const btns = [...e.currentTarget.querySelectorAll<HTMLButtonElement>('button.emoji-btn')];
  const i = btns.indexOf(document.activeElement as HTMLButtonElement);
  if (i < 0 || !btns.length) return;
  e.preventDefault();
  const top0 = btns[0]!.offsetTop;
  const cols = Math.max(1, btns.findIndex((b) => b.offsetTop !== top0) === -1 ? btns.length : btns.findIndex((b) => b.offsetTop !== top0));
  const j =
    e.key === 'ArrowLeft' ? i - 1 : e.key === 'ArrowRight' ? i + 1 : e.key === 'ArrowUp' ? i - cols : e.key === 'ArrowDown' ? i + cols : e.key === 'Home' ? 0 : btns.length - 1;
  btns[Math.max(0, Math.min(btns.length - 1, j))]!.focus();
}

function EmojiGrid({ list, label, mine, onPick, itemLabel, testid }: { list: string[]; label: string; mine: (e: string) => boolean; onPick: (e: string) => void; itemLabel: (e: string) => string; testid?: string }) {
  return (
    <div className="picker-grid" role="group" aria-label={label} onKeyDown={gridKeys} data-testid={testid}>
      {list.map((e) => (
        <button key={e} type="button" className={`emoji-btn ${mine(e) ? 'mine' : ''}`} aria-label={itemLabel(e)} aria-pressed={mine(e)} data-testid="picker-emoji" onClick={() => onPick(e)}>
          {e}
        </button>
      ))}
    </div>
  );
}

/**
 * The built-in emoji set (or a network's allowed list), searchable in every language, with the recent ones first:
 * reactions (MessageMenu) and the composer's emoji button. `itemLabel` names a button for screen readers.
 */
export function EmojiPicker({
  allowed,
  recent,
  mine = () => false,
  onPick,
  single = false,
  itemLabel,
  className = 'picker',
  autoFocus = window.matchMedia('(hover: hover) and (pointer: fine)').matches,
}: {
  allowed?: string[];
  recent: string[];
  mine?: (e: string) => boolean;
  onPick: (e: string) => void;
  single?: boolean;
  itemLabel?: (e: string) => string;
  className?: string;
  /** The search box takes the focus (default: with a mouse; a phone's keyboard would cover the grid). */
  autoFocus?: boolean;
}) {
  const t = useT();
  const label = itemLabel ?? t.menu.reactWith;
  const [cat, setCat] = useState(0);
  const [q, setQ] = useState('');
  const pool = allowed ?? ALL_EMOJI;
  const results = q.trim() ? searchEmoji(q, pool) : null;
  const category = CATEGORIES[cat]!;
  return (
    <div className={className} data-testid="emoji-picker">
      <input
        type="search"
        className="picker-search"
        placeholder={t.reactions.search}
        aria-label={t.reactions.search}
        data-testid="picker-search"
        value={q}
        autoFocus={autoFocus}
        onChange={(e) => setQ(e.target.value)}
        onKeyDown={(e) => {
          // Enter takes the first match (type a word, press Enter), and never submits a form around the picker (the
          // composer's: it would send the message).
          if (e.key === 'Enter') {
            e.preventDefault();
            if (results?.length) onPick(results[0]!);
            return;
          }
          if (e.key === 'ArrowDown') {
            e.preventDefault();
            e.currentTarget.parentElement?.querySelector<HTMLButtonElement>('.picker-grid button')?.focus();
          }
        }}
      />
      {single && <p className="picker-hint">{t.reactions.oneOnly}</p>}
      {results ? (
        results.length ? (
          <EmojiGrid list={results.slice(0, 160)} label={t.reactions.search} mine={mine} onPick={onPick} itemLabel={label} testid="picker-results" />
        ) : (
          <p className="picker-empty" data-testid="picker-empty">{t.reactions.noResults}</p>
        )
      ) : (
        <div className="picker-scroll">
          {recent.length > 0 && (
            <>
              <h3 className="picker-title">{t.reactions.recent}</h3>
              <EmojiGrid list={recent} label={t.reactions.recent} mine={mine} onPick={onPick} itemLabel={label} testid="picker-recent" />
            </>
          )}
          {allowed ? (
            <>
              <h3 className="picker-title">{t.reactions.available}</h3>
              <EmojiGrid list={allowed} label={t.reactions.available} mine={mine} onPick={onPick} itemLabel={label} testid="picker-allowed" />
            </>
          ) : (
            <>
              <div className="picker-tabs" role="tablist" aria-label={t.menu.moreReactions}>
                {CATEGORIES.map((c, i) => (
                  <button
                    key={c.id}
                    type="button"
                    role="tab"
                    aria-selected={i === cat}
                    aria-label={t.reactions.categories[c.id]}
                    title={t.reactions.categories[c.id]}
                    className={i === cat ? 'on' : ''}
                    onClick={() => setCat(i)}
                  >
                    {c.icon}
                  </button>
                ))}
              </div>
              <EmojiGrid list={category.emoji} label={t.reactions.categories[category.id]} mine={mine} onPick={onPick} itemLabel={label} />
            </>
          )}
        </div>
      )}
    </div>
  );
}
