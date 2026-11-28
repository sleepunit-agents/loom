/** The board's header row (docs/specs/boards.md, "The header row"): one slim line over the field. The board's
 * heading, then what needs the member, then one quiet mark while anything on the board is getting new data, then
 * Close as an icon at the far end. What needs the member is of two kinds:
 *
 * - Attention chips, one for each flagged placement on this board, in the board's order: the brick's name, its
 *   reference and its flag word. Built only from what the placements carry (the agent's stored flag, which takes no
 *   words, or the brick's own flag), never from words an agent wrote. Pressing one brings that placement into view
 *   and gives it the keyboard, and does nothing else: it clears no flag, sends no action, tells loom nothing.
 *   As many as the row really holds are shown, measured; where they must shorten, what a chip is about gives way
 *   with an ellipsis and its flag word never does. The rest become `+N`, which opens a small list of them, made of
 *   the same chips. On a phone, or where not even one chip fits beside the `+N`, the chips fold to one count,
 *   "N flagged", which opens all of them.
 * - Page-level notices, said here once instead of inside whichever brick drew them: a token whose fate is unknown or
 *   whose value was lost (./token-notices.ts), that loom was updated while the page was open, and how many bricks
 *   did not load. One is said in the row, in a few words with its one action. Two or more fold to one "N notices",
 *   which opens them in full, each with its action; on a phone even one is folded so (the CSS chooses).
 *
 * The row's height never changes as these come and go: it is one line of a fixed block size, nothing in it wraps,
 * and the lists open over the board beneath it, never inside the row. */
import { useLayoutEffect, useRef, useState, type KeyboardEvent } from 'react';
import { dismissTokenNotice, noticeBrief, noticeWords, useTokenNotices, type TokenNotice } from './token-notices';

/** A flagged placement, as its chip says it. */
export type Attention = { id: string; title: string; sub: string; flag: string };

/** The least room a chip's subject (its brick's name and reference) is cut to, an ellipsis included, before the chip
 * goes into the `+N` instead. Its flag word is never cut. */
export const SUBJECT_LEAST = 48;
/** The gap between chips when the strip's own cannot be read (`var(--bk-2)`). */
const GAP = 8;
/** Where the chips always fold to one count: the CSS's phone width (`board-kit.css`, 639 px). */
const PHONE = '(max-width: 639px)';

/** One chip as the row measured it, drawn whole: its width, its subject's, and (where the browser can say) the width
 * of each first so many characters of its subject, so a subject is cut where a character ends. */
export type ChipSize = { whole: number; subject: number; prefixes?: readonly number[] };
/** What the header row measured: the strip's room, each chip, the `+N` at its widest, the gap, the ellipsis, and
 * whether this is a phone. */
export type Room = { width: number; chips: readonly ChipSize[]; more: number; gap: number; ellipsis?: number; phone: boolean };

/** The least a chip can be: whole, less what its subject gives up down to `SUBJECT_LEAST`. */
export const leastOf = (c: ChipSize) => c.whole - Math.max(0, c.subject - SUBJECT_LEAST);

/** How many of the chips the row shows: as many as really fit in its width, each whole where there is room and else
 * with its subject shortened, and the `+N` taking only what is left; where not even one fits beside the `+N`, or on a
 * phone, none and a count. Chips are measured, so the answer is the row's real room, not a guess at a chip's width. */
export function chipsShown(room: Room, count: number): { shown: number; counted: boolean } {
  if (count === 0) return { shown: 0, counted: false };
  if (room.phone || room.chips.length < count) return { shown: 0, counted: true };
  const fits = (k: number, more: boolean) => {
    let used = (k - 1) * room.gap + (more ? room.gap + room.more : 0);
    for (let i = 0; i < k; i++) used += leastOf(room.chips[i]);
    return used <= room.width;
  };
  if (fits(count, false)) return { shown: count, counted: false };
  for (let k = count - 1; k >= 1; k--) if (fits(k, true)) return { shown: k, counted: false };
  return { shown: 0, counted: true };
}

/** How wide each shown chip's subject may be, so the shown chips and any `+N` fill no more than the row: none cut
 * where all fit whole, else the longest subjects give way first, each to no less than `SUBJECT_LEAST` (or its own
 * width, if less). `undefined` is a subject drawn whole. */
export function subjectCuts(room: Room, shown: number, more: boolean): (number | undefined)[] {
  const chips = room.chips.slice(0, shown);
  const fixed = chips.reduce((sum, c) => sum + c.whole - c.subject, 0) + Math.max(0, shown - 1) * room.gap + (more ? room.gap + room.more : 0);
  const left = room.width - fixed, subjects = chips.map((c) => c.subject);
  if (subjects.reduce((a, b) => a + b, 0) <= left) return chips.map(() => undefined);
  const floor = (s: number) => Math.min(s, SUBJECT_LEAST);
  const total = (cap: number) => subjects.reduce((sum, s) => sum + Math.max(floor(s), Math.min(s, cap)), 0);
  // The widest whole-pixel cap that fits.
  let cap = 0, high = Math.floor(Math.max(...subjects));
  while (cap < high) { const mid = Math.ceil((cap + high) / 2); if (total(mid) <= left) cap = mid; else high = mid - 1; }
  return subjects.map((s) => { const w = Math.max(floor(s), cap); return w >= s ? undefined : w; });
}

/** A subject cut to `cap`: as many of its first characters as fit with the ellipsis, spaces at the cut dropped
 * ("Session…", never "Session …"), so the chip ends where its words do. Without measured prefixes, nothing: the
 * subject is then cut by its CSS at `cap`, fading at its end. */
export function cutSubject(subject: string, size: ChipSize, ellipsis: number, cap: number): string | undefined {
  const at = size.prefixes;
  if (!at || at.length !== subject.length + 1) return undefined;
  for (let n = subject.length - 1; n >= 1; n--) {
    const kept = subject.slice(0, n).trimEnd();
    if (kept && at[kept.length] + ellipsis <= cap) return kept + '…';
  }
  return subject.charAt(0) + '…';
}

/** A chip's subject: the brick's name and its reference. */
const subjectOf = (a: Attention) => `${a.title}${a.sub ? ' ' + a.sub : ''}`;
/** A chip's flag part, said after its subject: never shortened. */
const flagOf = (a: Attention) => ` · ${a.flag.charAt(0).toLowerCase()}${a.flag.slice(1)}`;
/** A chip's words: the brick's name, its reference, and its flag word. */
export const attentionWords = (a: Attention) => subjectOf(a) + flagOf(a);

/** A chip's insides: the mark, the subject (which is what shortens, with an ellipsis), and the flag word, whole. */
/** A chip's cut, if it has one: the subject's words cut where a character ends, or (unmeasured) its CSS width, where it fades. */
type Cut = { words: string } | { width: number };
const ChipWords = ({ a, cut, subject }: { a: Attention; cut?: Cut; subject?: (el: HTMLSpanElement | null) => void }) => <>
  <i aria-hidden="true" />
  <span className="boards-chip-words">
    <span ref={subject} className="boards-chip-subject" data-cut={cut ? 'true' : undefined} style={cut && 'width' in cut ? { maxWidth: cut.width } : undefined}>{cut && 'words' in cut ? cut.words : subjectOf(a)}</span>
    <span className="boards-chip-flag">{flagOf(a)}</span>
  </span>
</>;

/** A chip in the row or its list. Its whole words are its name and title, cut or not. */
function Chip({ a, cut, onJump }: { a: Attention; cut?: Cut; onJump(id: string): void }) {
  return <button type="button" className="board-chip boards-head-chip" data-flagged="true" title={attentionWords(a)} aria-label={cut ? attentionWords(a) : undefined} onClick={() => onJump(a.id)}><ChipWords a={a} cut={cut} /></button>;
}

/** Reads a measured width: the layout's own, to the fraction of a pixel. */
const wide = (el: Element | null | undefined) => (el ? el.getBoundingClientRect?.().width ?? (el as HTMLElement).clientWidth ?? 0 : 0);
function gapOf(el: Element) {
  try { const gap = parseFloat(getComputedStyle(el).columnGap); return Number.isFinite(gap) ? gap : GAP; } catch { return GAP; }
}
/** The width of each first so many characters of an element's one text, as laid out; none where it cannot be read. */
function prefixesOf(el: Element | null | undefined): number[] | undefined {
  const text = el?.firstChild;
  if (!text || text.nodeType !== 3 || typeof document === 'undefined' || typeof document.createRange !== 'function') return undefined;
  const range = document.createRange(), out = [0], length = (text as Text).length;
  for (let n = 1; n <= length; n++) { range.setStart(text, 0); range.setEnd(text, n); out.push(range.getBoundingClientRect().width); }
  return out;
}
const same = (a: Room, b: Room) => JSON.stringify(a) === JSON.stringify(b);

/** Every token notice in full, each with its Dismiss: part of what the header's notices open. */
export function TokenNoticeList({ notices }: { notices: readonly TokenNotice[] }) {
  return <>{notices.map((notice) => (
    <li key={notice.id} data-token-notice={notice.fate}>
      <p>{noticeWords(notice)}</p>
      <button type="button" className="boards-head-act" aria-label={`Dismiss the notice for ${notice.label}`} onClick={() => dismissTokenNotice(notice.id)}>Dismiss</button>
    </li>
  ))}</>;
}

const UPDATED = 'loom was updated: the page reloads when your message is sent or cleared';
const didNotLoad = (lost: number) => (lost === 1 ? '1 brick didn’t load' : `${lost} bricks didn’t load`);

type Open = 'more' | 'notices' | null;

export function BoardHead({ heading, attention, onJump, notices, stale, reload, lost, onTryAll, getting, closed, onClose, onReopen, tokenNotices: given }: {
  heading: string;
  /** The flagged placements, in the board's order. */
  attention: readonly Attention[];
  /** Bring a placement into view and give it the keyboard. */
  onJump(id: string): void;
  /** This is the board on screen: the page's own notices are said in its row and no other. */
  notices: boolean;
  /** loom now serves a newer page than this one. */
  stale: boolean;
  reload(): void;
  /** How many of this board's bricks did not load, their own tries spent. */
  lost: number;
  onTryAll(): void;
  /** Some placement on the board is getting new data. */
  getting: boolean;
  closed: boolean;
  onClose(): void;
  onReopen(): void;
  /** The token notices to say, for the gallery; the page's own (./token-notices.ts) otherwise. */
  tokenNotices?: readonly TokenNotice[];
}) {
  const kept = useTokenNotices(), tokens = given ?? kept;
  const strip = useRef<HTMLDivElement>(null), ruler = useRef<HTMLDivElement>(null), rulerMore = useRef<HTMLSpanElement>(null), rulerEllipsis = useRef<HTMLSpanElement>(null);
  const ruled = useRef(new Map<string, { chip?: Element | null; subject?: Element | null }>());
  const rule = (id: string, part: 'chip' | 'subject') => (el: Element | null) => { ruled.current.set(id, { ...ruled.current.get(id), [part]: el }); };
  const [room, setRoom] = useState<Room>({ width: 0, chips: [], more: 0, gap: GAP, phone: false });
  // The chips are drawn whole, unseen, in a ruler under the strip; the strip's own width is the room the heading,
  // the notices, the mark and Close leave it. Both are read again whenever either changes size (a resize, the fonts
  // arriving) and whenever the chips change.
  const words = attention.map((a) => a.id + '\t' + attentionWords(a)).join('\n');
  const latest = useRef(attention);
  latest.current = attention;
  useLayoutEffect(() => {
    const el = strip.current;
    if (!el) return;
    const phone = typeof matchMedia === 'function' ? matchMedia(PHONE) : null;
    const measure = () => {
      const chips: ChipSize[] = [];
      for (const a of latest.current) {
        const at = ruled.current.get(a.id);
        if (!at?.chip) break;
        chips.push({ whole: wide(at.chip), subject: wide(at.subject), prefixes: prefixesOf(at.subject) });
      }
      const next: Room = { width: Math.floor(wide(el)), chips, more: wide(rulerMore.current), gap: gapOf(el), ellipsis: wide(rulerEllipsis.current), phone: !!phone?.matches };
      setRoom((now) => (same(now, next) ? now : next));
    };
    measure();
    const watch = new ResizeObserver(measure);
    watch.observe(el);
    if (ruler.current) watch.observe(ruler.current);
    phone?.addEventListener?.('change', measure);
    return () => { watch.disconnect(); phone?.removeEventListener?.('change', measure); };
  }, [words]);
  const [open, setOpen] = useState<Open>(null);
  const toggle = (which: Exclude<Open, null>) => setOpen((now) => (now === which ? null : which));
  const fit = chipsShown(room, attention.length);
  const shown = attention.slice(0, fit.shown), rest = attention.slice(fit.shown);
  const cuts = subjectCuts(room, fit.shown, rest.length > 0).map((width, i): Cut | undefined => {
    if (width === undefined) return undefined;
    const words = cutSubject(subjectOf(shown[i]), room.chips[i], room.ellipsis ?? 0, width);
    return words === undefined ? { width } : { words };
  });
  const tokenNotices = notices ? tokens : [], updated = notices && stale, failed = notices ? lost : 0;
  const count = tokenNotices.length + (updated ? 1 : 0) + (failed > 0 ? 1 : 0), folded = count > 1;
  // A list whose things have all gone closes.
  const opened: Open = open === 'more' && rest.length ? 'more' : open === 'notices' && count ? 'notices' : null;
  const jump = (id: string) => { setOpen(null); onJump(id); };
  const escape = (e: KeyboardEvent) => { if (e.key === 'Escape' && opened) { e.stopPropagation(); setOpen(null); } };
  return (
    <header className="boards-head" onKeyDown={escape}>
      <h1>{heading}</h1>
      <div ref={strip} className="boards-head-chips" data-some={attention.length > 0} role="group" aria-label="Flagged on this board">
        {shown.map((a, i) => <Chip key={a.id} a={a} cut={cuts[i]} onJump={jump} />)}
        {rest.length > 0 && (
          <button type="button" className="board-chip boards-head-more" data-flagged="true" aria-expanded={opened === 'more'}
            aria-label={fit.counted ? `${rest.length} flagged: show them` : `${rest.length} more flagged: show them`} onClick={() => toggle('more')}>
            {fit.counted ? <><i aria-hidden="true" />{rest.length} flagged</> : `+${rest.length}`}
          </button>
        )}
        {attention.length > 0 && (
          <div className="boards-head-ruler" aria-hidden="true">
            <div ref={ruler}>
              {attention.map((a) => <span key={a.id} ref={rule(a.id, 'chip')} data-ruler="chip" className="board-chip boards-head-chip" data-flagged="true"><ChipWords a={a} subject={rule(a.id, 'subject')} /></span>)}
              <span ref={rulerMore} data-ruler="more" className="board-chip boards-head-more">+{attention.length}</span>
              <span className="board-chip boards-head-chip"><span className="boards-chip-words"><span ref={rulerEllipsis} data-ruler="ellipsis" className="boards-chip-subject">…</span></span></span>
            </div>
          </div>
        )}
      </div>
      {count > 0 && (
        <span className="boards-notices" data-folded={folded}>
          {!folded && tokenNotices.length > 0 && (
            <span className="boards-notice" data-notice="token" role="alert">
              <button type="button" className="boards-notice-words" aria-expanded={opened === 'notices'} title={noticeWords(tokenNotices[0])} onClick={() => toggle('notices')}>{noticeBrief(tokenNotices[0])}</button>
            </span>
          )}
          {!folded && updated && (
            <span className="boards-notice" data-notice="update" role="status">
              <span className="boards-notice-words" title={UPDATED}>loom was updated<span className="boards-notice-more">{UPDATED.slice('loom was updated'.length)}</span></span>
              <button type="button" className="boards-head-act" onClick={reload}>Reload now</button>
            </span>
          )}
          {!folded && failed > 0 && (
            <span className="boards-notice" data-notice="lost" role="alert">
              <span className="boards-notice-words">{didNotLoad(failed)}</span>
              <button type="button" className="boards-head-act" onClick={onTryAll}>Try all again</button>
            </span>
          )}
          {/* Folded: two or more, or any on a phone. */}
          <button type="button" className="boards-notice-fold" role={folded ? 'alert' : undefined} aria-expanded={opened === 'notices'} onClick={() => toggle('notices')}>
            {count > 1 ? `${count} notices` : tokenNotices.length ? 'Token notice' : updated ? 'loom was updated' : didNotLoad(failed)}
          </button>
        </span>
      )}
      {getting && <span className="boards-getting" role="status" aria-label="Getting new data" title="Getting new data" />}
      {closed
        ? <button type="button" className="boards-head-act boards-reopen" onClick={onReopen}>Reopen</button>
        : <button type="button" className="boards-close" aria-label="Close board" title="Close board" onClick={onClose}><svg viewBox="0 0 16 16" aria-hidden="true"><path d="m4 4 8 8M12 4l-8 8" /></svg></button>}
      {opened === 'more' && (
        <div className="boards-head-panel" role="group" aria-label={fit.counted ? 'Flagged on this board' : 'More flagged on this board'}>
          {rest.map((a) => <Chip key={a.id} a={a} onJump={jump} />)}
        </div>
      )}
      {opened === 'notices' && (
        <div className="boards-head-panel" role="group" aria-label="Notices">
          <ul className="boards-notice-list">
            <TokenNoticeList notices={tokenNotices} />
            {updated && <li data-notice="update"><p>{UPDATED}.</p><button type="button" className="boards-head-act" onClick={reload}>Reload now</button></li>}
            {failed > 0 && <li data-notice="lost"><p>{didNotLoad(failed)}.</p><button type="button" className="boards-head-act" onClick={() => { setOpen(null); onTryAll(); }}>Try all again</button></li>}
          </ul>
        </div>
      )}
    </header>
  );
}
