import { useEffect, useLayoutEffect, useRef, useState, type HTMLAttributes, type ReactNode } from 'react';
import { reducedMotion } from './nav';

// A message's bubble as a card with two faces (extension.ts: MessageFlip): the bubble itself in front, an
// augmentation's back face behind it (a translation). Turning it is a 3D turn around the vertical axis, a cross-fade
// under reduced motion. The two faces rarely have the same size: during the turn the leaving face is taken out of the
// flow at its size, the arriving one lies in the flow at its own (its width held, so its text does not reflow), and
// the card's box goes from one size to the other. The list only ever sees a box that grows or shrinks smoothly,
// never a jump; once turned, the hidden face is out of the layout (the front stays mounted: its pictures and players
// keep their state).

export type Side = 'front' | 'back';

/** How long a turn takes (ms): the turn itself, and the cross-fade that replaces it under reduced motion. */
export const TURN_MS = 400;
export const FADE_MS = 200;

/**
 * The keyframes of a face during a turn: `leaving` goes from facing the reader to facing away, the other comes the
 * other way round. Towards the back the card turns one way, back to the front the other way (it is turned back).
 */
export function turnFrames(toBack: boolean, leaving: boolean, reduce: boolean): Keyframe[] {
  if (reduce) return leaving ? [{ opacity: 1 }, { opacity: 0 }] : [{ opacity: 0 }, { opacity: 1 }];
  const sign = toBack ? 1 : -1;
  const from = leaving ? 0 : -180 * sign;
  const to = leaving ? 180 * sign : 0;
  return [{ transform: `perspective(900px) rotateY(${from}deg)` }, { transform: `perspective(900px) rotateY(${to}deg)` }];
}

interface Size {
  w: number;
  h: number;
}

export function FlipCard({
  side,
  busy,
  own,
  pressing,
  back,
  children,
  ...rest
}: {
  /** The face to show: the card turns when it changes. */
  side: Side;
  /** The back is on its way (a translation asked): a slight sway of the front, aria-busy. */
  busy?: boolean;
  own: boolean;
  pressing?: boolean;
  /** The back face's content (drawn while it shows, and during a turn). */
  back?: ReactNode;
  /** The front face: the bubble. */
  children: ReactNode;
} & HTMLAttributes<HTMLDivElement>) {
  const card = useRef<HTMLDivElement>(null);
  const front = useRef<HTMLDivElement>(null);
  const rear = useRef<HTMLDivElement>(null);
  // The face settled on, and a turn under way (from its size).
  const [face, setFace] = useState<Side>(side);
  const [turn, setTurn] = useState<{ to: Side; from: Size } | null>(null);
  const [lock, setLock] = useState<Size | null>(null);
  const timer = useRef<number>(undefined);
  useEffect(() => () => window.clearTimeout(timer.current), []);
  const wanted = back ? side : 'front';

  // A turn asked: measure the face shown now (still alone in the flow), then draw both.
  useLayoutEffect(() => {
    if (turn || wanted === face || !card.current) return;
    const r = card.current.getBoundingClientRect();
    if (!r.width || !card.current.isConnected) {
      setFace(wanted);
      return;
    }
    setTurn({ to: wanted, from: { w: r.width, h: r.height } });
  }, [wanted, face, turn]);

  // Both faces drawn: the arriving one in the flow at its own size; animate the box and the two faces.
  useLayoutEffect(() => {
    if (!turn || lock || !card.current) return;
    const el = card.current;
    const to = el.getBoundingClientRect();
    setLock({ w: to.width, h: to.height });
    const reduce = reducedMotion();
    const ms = reduce ? FADE_MS : TURN_MS;
    const opts: KeyframeAnimationOptions = { duration: ms, easing: 'cubic-bezier(0.4, 0, 0.2, 1)' };
    const toBack = turn.to === 'back';
    const leaving = toBack ? front.current : rear.current;
    const arriving = toBack ? rear.current : front.current;
    leaving?.animate(turnFrames(toBack, true, reduce), { ...opts, fill: 'forwards' });
    arriving?.animate(turnFrames(toBack, false, reduce), opts);
    const box = el.animate(
      [
        { width: `${turn.from.w}px`, height: `${turn.from.h}px` },
        { width: `${to.width}px`, height: `${to.height}px` },
      ],
      opts,
    );
    let done = false;
    const end = () => {
      if (done) return;
      done = true;
      leaving?.getAnimations().forEach((a) => a.cancel());
      setFace(turn.to);
      setTurn(null);
      setLock(null);
    };
    box.onfinish = end;
    box.oncancel = end;
    // A tab in the background may never run the animation: settle anyway.
    window.clearTimeout(timer.current);
    timer.current = window.setTimeout(end, ms + 300);
  }, [turn, lock]);

  const both = !!turn;
  const showBack = (face === 'back' || both) && !!back;
  const leavingFace = turn ? (turn.to === 'back' ? 'front' : 'back') : undefined;
  // The leaving face during a turn: out of the flow, at the size it had, on the bubble's side.
  const away = (s: Side) =>
    leavingFace === s && turn
      ? ({ position: 'absolute', top: 0, [own ? 'right' : 'left']: 0, width: turn.from.w, height: turn.from.h, margin: 0 } as const)
      : undefined;
  // The arriving face keeps its width while the box changes size (no reflow of its text).
  const held = (s: Side) => (turn && turn.to === s && lock ? { width: lock.w } : undefined);
  const hidden = (s: Side) => !both && face !== s;
  const shownSide = turn ? turn.to : face;
  return (
    <div
      ref={card}
      className={`flip-card ${both ? 'turning' : ''} ${busy && shownSide === 'front' ? 'busy' : ''} ${pressing ? 'pressing' : ''}`}
      data-side={shownSide}
      aria-busy={busy || undefined}
      {...rest}
    >
      <div
        ref={front}
        className="flip-face flip-front"
        style={{ ...away('front'), ...held('front') }}
        hidden={hidden('front')}
        aria-hidden={shownSide !== 'front' || undefined}
        inert={shownSide !== 'front'}
      >
        {children}
      </div>
      {showBack && (
        <div
          ref={rear}
          className="flip-face flip-back"
          data-testid="bubble-back"
          style={{ ...away('back'), ...held('back') }}
          aria-hidden={shownSide !== 'back' || undefined}
          inert={shownSide !== 'back'}
        >
          {back}
        </div>
      )}
    </div>
  );
}
