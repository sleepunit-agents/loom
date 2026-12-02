/** The boards page (docs/specs/boards.md): a conversation, and a second window the agent fills from bricks.
 * The page draws the thread's boards and nothing else there; what is on screen is a record, never page state. */
import { afterOwnWrite } from './own-writes';
import { Component, Suspense, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type FormEvent, type ReactNode, type TouchEvent } from 'react';
import { createRoot } from 'react-dom/client';
import { ArrowUpIcon } from 'lucide-react';
import { useDataQuery } from '../data/graphql';
import { memberOperation } from '../data/operation';
import { useCommsDraft } from '../pieces/comms/drafts';
import { useSession } from '../signin/use-session';
import { gateFor } from '../signin/gate-address';
import type { FaceState } from '../face-model';
import { InputGroup, InputGroupAddon, InputGroupButton, InputGroupTextarea } from '../pair/ui/input-group';
import { MessageScroller, MessageScrollerButton, MessageScrollerContent, MessageScrollerProvider, MessageScrollerViewport } from '../pair/ui/message-scroller';
import { emptyTail, threadId, TranscriptPage, type ThreadTail } from '../pair/transcript';
import { brickView, type Params, type Place } from './bricks';
import { Fetching, Here, Loading, Lost } from './brick-kit';
import { BoardHead, type Attention } from './board-head';
import { hasSmallPlace, layout, type Form, type Slot } from './layout';
import { columnsOf, landingFor, markOf, markWords, moveFrom, placeOf, strongest, type Direction } from './map';
import { Minimap, type Room } from './minimap';
import { PlacementFrame } from './placement';
import { Badge } from './ui/badge';
import { buildChanged } from './build';
import { AgentFace, FACE } from './agent-face';
import { useAgentNames } from './agents-data';
import { BridgeReceipt, ThreadHead, ThreadStop, threadHeadQuery } from './threads';
import { CommandMenu } from './command-menu';
import { Notify, useNotifyWorker } from './notify';
import { usePageTitle } from './title';
import { reducedMotion, wearMotion } from '../access';
import { Remembered } from '../data/graphql/remembered';
import { refreshRelaxed } from '../data/graphql/pace';
import { forgetAnswers, rememberedFor } from './remember';
import { Wear } from './wear';
import '../pair/screen.css';
import './board.css';
import './board-kit.css';

// This page has no boot script, so it starts by following the device (access.ts answers what moves). Once the
// member is known it wears their own Reduce motion, and of their Appearance nothing else (./wear.ts).
wearMotion('follow');

// A brick's data is read again every few seconds (../data/graphql/pace.ts). What the member does here is not kept
// waiting for that: the moment loom answers a write of this page, the bricks on screen are asked for now. Two
// writes change no brick's data and ask nothing: looking at a flagged placement, and the report of a brick's
// action, which follows the action's own write.
// The command menu's asking of the catalogue is a read sent by the same door, and asks nothing either.
// A visit (the board came on screen or left it) changes what the map says of it, and no brick's data either.
const QUIET_WRITES = new Set(['/api/boards/seen', '/api/boards/visit', '/api/boards/act', '/api/bricks/catalogue']);
afterOwnWrite((path) => { if (!QUIET_WRITES.has(path)) refreshRelaxed(); });

/** How long the map takes to slide to another board (./board.css, `.boards-map`). */
const SLIDE_MS = 600;
type Placement = { id: string; brick: string; params: string; rank: number; placedByKind: string; big: boolean; canBeBig: boolean; flagged: boolean };
type Board = { id: string; thread: string; title: string; revision: number; closed: boolean; trailAt: string; /** focus or compare: fixed for the board's life. */ layout: string; placements: Placement[];
  /** The board it was dug from (the map), or none for a line of work. */ parent?: string | null; /** The one mark loom works out for it (./map.ts). */ mark?: string | null };
const boardFields = 'id thread title revision closed trailAt layout parent mark placements{id brick params rank placedByKind big canBeBig flagged}';
/** A board's name where it has no title: its big brick's, else its first's (as its header row is headed). */
function boardName(b: Board): string {
  if (b.title) return b.title;
  const lead = b.placements.find((p) => p.big) ?? b.placements[0];
  if (!lead) return '';
  try { return brickView(lead.brick).title(JSON.parse(lead.params) as Params); } catch { return lead.brick; }
}
/** The keys that move on the map (Alt and an arrow), and the swipe that does on a phone's open map. */
const ARROWS: Record<string, Direction> = { ArrowUp: 'up', ArrowDown: 'down', ArrowLeft: 'left', ArrowRight: 'right' };
/** The one id the address holds: a board's, a thread's, or none. */
function address(): { board?: string; thread?: string } {
  const [, , kind, id] = location.pathname.split('/');
  return kind === 'b' && id ? { board: decodeURIComponent(id) } : kind === 't' && id ? { thread: decodeURIComponent(id) } : {};
}
const go = (path: string, replace = false) => { if (location.pathname !== path) history[replace ? 'replaceState' : 'pushState'](null, '', path); };
/** Going to another thread or board from inside the page: the address changes, and whoever resolves it is told. */
const moved = new Set<() => void>();
const visit = (path: string) => { go(path); for (const tell of [...moved]) tell(); };
/** Where the member went, once it is known to be in this page's thread. A new one each time they go. */
type At = { board?: string };

/** How long a placement waits before it draws a failed body again by itself, each time in turn. After the last it
 * stops and offers the member the same. An array so a suite can shorten or empty it. */
export const brickRetryMs = [700, 2500];

/** A brick's body is fetched when a board first shows it (./bricks.tsx). One that fails, as when loom was deployed
 * while the page stayed open and the old file is gone, or a body that threw, is drawn again by its own placement
 * after a moment, twice, saying only that it is being fetched again. The rest of the board stays drawn. If it still
 * fails the placement says sorry and offers to try again, and the board's header row counts it among the bricks that
 * did not load, with Try all again (`retry`). That loom now serves a newer page is said in the header row too, once
 * (see `stale` below), not in each placement. */
class BodyBoundary extends Component<{ children: ReactNode; onLost(): void; /** Makes the body fetchable again (bricks.tsx `again`). */ again?(): void;
  /** Told when the body's own tries are spent (true) and when it is drawn again (false). */ onGaveUp(gaveUp: boolean): void;
  /** Raised by the header row's Try all again: a body that gave up is fetched again. */ retry: number }, { failed: boolean; tries: number; why: string }> {
  state = { failed: false, tries: 0, why: '' };
  private timer: ReturnType<typeof setTimeout> | undefined;
  // What was caught is kept, cut short, and shown under the sorry line: a brick that fails on one person's screen and
  // not another's can only be mended from what it said.
  static getDerivedStateFromError(error: unknown) { return { failed: true, why: (error instanceof Error ? `${error.name}: ${error.message}` : String(error)).replace(/\s+/g, ' ').slice(0, 200) }; }
  componentDidCatch() {
    this.props.onLost();
    const wait = brickRetryMs[this.state.tries];
    if (wait !== undefined) this.timer = setTimeout(() => { this.props.again?.(); this.setState(({ tries }) => ({ failed: false, tries: tries + 1 })); }, wait);
    else this.props.onGaveUp(true);
  }
  componentDidUpdate(before: { retry: number }) { if (before.retry !== this.props.retry && this.gaveUp()) this.tryAgain(); }
  componentWillUnmount() { clearTimeout(this.timer); if (this.gaveUp()) this.props.onGaveUp(false); }
  private gaveUp() { return this.state.failed && this.state.tries >= brickRetryMs.length; }
  private tryAgain = () => { this.props.again?.(); this.props.onGaveUp(false); this.setState({ failed: false, tries: brickRetryMs.length }); };
  render() {
    if (!this.state.failed) return this.props.children;
    if (this.state.tries < brickRetryMs.length) return <Fetching />;
    return <Lost again={this.tryAgain} why={this.state.why} />;
  }
}

function BoardView({ board, live, shown, stale, onRemove, onMaximize, onClose, onLost }: { board: Board; /** loom now serves a newer page than this one. */ stale: boolean; /** It is the board on screen (or sliding off it): its bricks are drawn. Any other board on the map is its frames alone: no body, no read, no brick fetched. */ live: boolean;
  /** It is the board on screen, the one whose header row says the page's own notices. */ shown: boolean; onRemove(id: string): void; onMaximize(id: string): void; onClose(): void; /** A brick's body could not be fetched. */ onLost(): void }) {
  const field = useRef<HTMLDivElement>(null);
  const [area, setArea] = useState({ w: 0, h: 0 });
  useLayoutEffect(() => {
    const el = field.current!;
    const measure = () => setArea({ w: el.clientWidth, h: el.clientHeight });
    measure();
    const watch = new ResizeObserver(measure);
    watch.observe(el);
    return () => watch.disconnect();
  }, []);
  const placements = board.placements.map((p) => ({ ...p, view: brickView(p.brick), values: JSON.parse(p.params) as Params }));
  // A brick with nothing to show (the kit's `Empty`: an empty list, a record that is gone) folds out of the layout:
  // the rest are laid out as if it were not there. It stays drawn, unseen, so its reads go on and it comes back by
  // itself when it has something again.
  const [empty, setEmpty] = useState<ReadonlySet<string>>(() => new Set());
  const blank = (id: string) => live && empty.has(id);
  const slots = area.w ? layout(placements.filter((p) => !blank(p.id)).map((p) => ({ id: p.id, fits: p.view.fits, big: p.big })), area, board.layout) : new Map<string, Slot>();
  // The form a placement was last drawn in: an empty one keeps it while it is unseen, so its body is not drawn anew.
  const forms = useRef(new Map<string, Form>());
  // The one rule the controls follow (./layout.ts, `boardLayouts`): a layout with a place for small bricks lets a
  // placement be made big and folds what does not fit; one without has no maximize, no folded row, nothing to fold.
  const small = hasSmallPlace(board.layout);
  // A placement is drawn where it will rest and faded in; one already there moves by its transform.
  const seen = useRef(new Set<string>());
  const [, settle] = useState(0);
  useEffect(() => {
    const fresh = placements.filter((p) => slots.get(p.id) && !seen.current.has(p.id));
    if (!fresh.length) return;
    const frame = requestAnimationFrame(() => { for (const p of fresh) seen.current.add(p.id); settle((n) => n + 1); });
    return () => cancelAnimationFrame(frame);
  });
  const folded = placements.filter((p) => slots.get(p.id)?.form === 'folded');
  const lead = placements.find((p) => p.big) ?? placements[0];
  // An untitled board is headed by its leading brick's name alone: a reference is never a heading.
  const heading = board.title || (lead ? lead.view.title(lead.values) : '');
  // A brick's own flag: raised by the page when it sees the change happen, kept only while the page is open.
  const [own, setOwn] = useState<Record<string, string>>({});
  const raise = useCallback((id: string, name: string) => setOwn((now) => (now[id] === name ? now : { ...now, [id]: name })), []);
  const looked = (p: Placement) => {
    if (own[p.id]) setOwn(({ [p.id]: _gone, ...rest }) => rest);
    if (p.flagged) void memberOperation('boards.seen', { board: board.id, placement: p.id }).catch(() => {});
  };
  // The header row (./board-head.tsx). Its chips are the flagged placements, in the board's order, by what each
  // placement already carries; pressing one brings the placement (or its folded chip) into view and focuses it,
  // and nothing else.
  const attention: Attention[] = placements.filter((p) => (p.flagged || own[p.id]) && !blank(p.id))
    .map((p) => ({ id: p.id, title: p.view.title(p.values), sub: p.view.sub(p.values), flag: own[p.id] || 'Look here' }));
  const anchors = useRef(new Map<string, HTMLElement>()), anchoring = useRef(new Map<string, (el: HTMLElement | null) => void>());
  const anchor = (id: string) => {
    let set = anchoring.current.get(id);
    if (!set) anchoring.current.set(id, set = (el) => { if (el) anchors.current.set(id, el); else anchors.current.delete(id); });
    return set;
  };
  const jump = (id: string) => {
    const el = anchors.current.get(id);
    el?.scrollIntoView?.({ block: 'nearest', inline: 'nearest', behavior: reducedMotion() ? 'auto' : 'smooth' });
    el?.focus?.({ preventScroll: true });
  };
  // Which placements are getting new data, and which bodies did not load: each said once, in the header row.
  const [getting, setGetting] = useState<ReadonlySet<string>>(() => new Set());
  const [lost, setLost] = useState<ReadonlySet<string>>(() => new Set());
  const [retry, setRetry] = useState(0);
  const mark = (set: typeof setGetting, id: string, on: boolean) => set((now) => {
    if (now.has(id) === on) return now;
    const next = new Set(now);
    if (on) next.add(id); else next.delete(id);
    return next;
  });
  const telling = useRef(new Map<string, { getting(on: boolean): void; lost(on: boolean): void; empty(on: boolean): void }>());
  const tell = (id: string) => {
    let t = telling.current.get(id);
    if (!t) telling.current.set(id, t = { getting: (on) => mark(setGetting, id, on), lost: (on) => mark(setLost, id, on), empty: (on) => mark(setEmpty, id, on) });
    return t;
  };
  // Every brick drawn has nothing to show: one short line in place of empty frames.
  const allEmpty = live && placements.length > 0 && placements.every((p) => blank(p.id));
  return (
    <section className="boards-board" aria-label={heading || 'Board'} data-live={live} inert={!live}>
      <BoardHead heading={heading} attention={attention} onJump={jump} notices={shown} stale={stale} reload={() => location.reload()}
        lost={lost.size} onTryAll={() => setRetry((n) => n + 1)} getting={live && getting.size > 0} closed={board.closed} onClose={onClose}
        onReopen={() => void memberOperation('boards.reopen', { board: board.id }).catch(() => {})} />
      <div ref={field} className={small ? 'boards-field' : 'boards-field boards-field-all-big'} data-layout={board.layout}>
        {allEmpty && <p className="boards-empty" role="status">Nothing to show here right now.</p>}
        {placements.map((p) => {
          const slot = slots.get(p.id), hidden = blank(p.id);
          if (!hidden && (!slot || slot.form === 'folded')) return null;
          const form = slot && slot.form !== 'folded' ? slot.form : forms.current.get(p.id) ?? 'side';
          forms.current.set(p.id, form);
          const { Body } = p.view;
          return (
            <PlacementFrame key={p.id} title={p.view.title(p.values)} sub={p.view.sub(p.values)} form={form} entering={!seen.current.has(p.id)} hidden={hidden}
              flag={p.flagged || own[p.id] ? own[p.id] || 'Look here' : undefined} closed={board.closed} canMaximize={small && p.canBeBig && !p.big}
              onMaximize={() => onMaximize(p.id)} onRemove={() => onRemove(p.id)} onLook={() => looked(p)} onGetting={tell(p.id).getting} onEmpty={tell(p.id).empty} anchor={anchor(p.id)}
              style={slot && slot.form !== 'folded' ? { transform: `translate(${slot.x}px, ${slot.y}px)`, width: slot.w, height: slot.h } : undefined}>
              {live && <BodyBoundary onLost={onLost} again={p.view.again} onGaveUp={tell(p.id).lost} retry={retry}><Suspense fallback={<Loading />}><Body params={p.values} form={form} raise={(name) => raise(p.id, name)} act={(action, detail) => void memberOperation('boards.act', { board: board.id, placement: p.id, action, detail }).catch(() => {})} /></Suspense></BodyBoundary>}
            </PlacementFrame>
          );
        })}
      </div>
      {small && <div className="boards-folded" data-flagged={folded.some((p) => p.flagged || own[p.id])}>
        {/* How many did not fit, said once, then each by its name and reference. */}
        {folded.length > 0 && <span className="boards-folded-count">{folded.length} more</span>}
        {folded.map((p) => { const sub = p.view.sub(p.values), words = <><i aria-hidden="true" />{p.view.title(p.values)}{sub && <> <small>{sub}</small></>}</>; return p.canBeBig && !board.closed
          ? <Badge key={p.id} asChild variant="outline" className="board-chip"><button ref={anchor(p.id)} type="button" data-flagged={p.flagged || !!own[p.id]} title="Make this the big one"
              onPointerEnter={() => looked(p)} onClick={() => onMaximize(p.id)}>{words}</button></Badge>
          : <Badge key={p.id} asChild variant="outline" className="board-chip"><span ref={anchor(p.id)} tabIndex={-1} data-flagged={p.flagged || !!own[p.id]} onPointerEnter={() => looked(p)}>{words}</span></Badge>; })}
      </div>}
    </section>
  );
}

export function Page({ member, thread, agent, at, exists = false }: { member: string; thread: string; agent: string; at?: At; /** The thread is already there: it was read. */ exists?: boolean }) {
  const read = useDataQuery<{ threadBoards: Board[] }>(`query ThreadBoards($thread:String!){threadBoards(thread:$thread){${boardFields}}}`, { thread }, { keep: true });
  const all = useMemo(() => read.data?.threadBoards ?? [], [read.data]);
  // The map (./map.ts): the open boards as columns, a line of work on the ground floor and its digs above it.
  const columns = useMemo(() => columnsOf(all.map((b) => ({ ...b, parent: b.parent ?? null, mark: markOf(b.mark) }))), [all]);
  const open = useMemo(() => columns.flat(), [columns]);
  const [wanted, want] = useState(() => address().board);
  // With no board in the address, the thread opens on the open board the member last had on screen, else the newest
  // opened (threadEntry); until loom says, on the newest.
  const entryRead = useDataQuery<{ threadEntry: string | null }>('query ThreadEntry($thread:String!){threadEntry(thread:$thread)}', { thread }, { pause: !!wanted });
  const newest = useMemo(() => [...open].sort((a, b) => a.trailAt.localeCompare(b.trailAt) || a.id.localeCompare(b.id)).at(-1), [open]);
  const entry = !wanted && entryRead.status === 'live' ? open.find((b) => b.id === entryRead.data?.threadEntry) : undefined;
  const shown = all.find((b) => b.id === wanted && (!b.closed || address().board === b.id)) ?? entry ?? newest;
  // The page follows the thread (docs/specs/boards.md, "The map"). A board that closes under the page lands it where
  // loom's `landing` would: the parent of the lowest board closed, else the line of work beside it, else the
  // conversation alone; and where a dig replaced the stack the page was on, on that new dig (t-2513, t-2515). A board
  // that joins the map is shown when it is a new line of work, or a dig (with any dug above it) from the board on
  // screen. A dig elsewhere does not move the page: the minimap shows it.
  const lastTrail = useRef(''), before = useRef<Map<string, boolean> | null>(null), onScreenNow = useRef<string | undefined>(undefined);
  onScreenNow.current = shown?.id;
  useEffect(() => {
    if (read.status !== 'live') return;
    const prev = before.current, now = onScreenNow.current;
    before.current = new Map(all.map((b) => [b.id, b.closed]));
    const fresh = open.filter((b) => b.trailAt > lastTrail.current);
    const first = !lastTrail.current;
    for (const b of open) if (b.trailAt > lastTrail.current) lastTrail.current = b.trailAt;
    if (first || !prev) return;
    const here = all.find((b) => b.id === now);
    if (here?.closed && prev.get(here.id) === false) {
      const land = landingFor(all.map((b) => ({ ...b, parent: b.parent ?? null, mark: markOf(b.mark) })), here.id);
      // A reopened stack comes back whole (A → B → C), so the page climbs every floor that joined above the
      // landing, to the dig that was reopened, and does not stop on the first.
      let top = land?.id;
      for (let dig = top && fresh.filter((b) => b.parent === top).at(-1); dig; dig = fresh.filter((b) => b.parent === top).at(-1)) top = dig.id;
      return want(top ?? '');
    }
    const line = fresh.filter((b) => !b.parent).at(-1);
    if (line) return want(line.id);
    let top = now;
    for (let dig = fresh.find((b) => b.parent === top); dig; dig = fresh.find((b) => b.parent === top)) top = dig.id;
    if (top !== now && top) want(top);
  }, [read.status, all, open]);
  const entering = !wanted && entryRead.status === 'loading';
  useEffect(() => {
    if (read.status !== 'live' || entering) return;
    go(shown ? '/app/b/' + encodeURIComponent(shown.id) : '/app/t/' + encodeURIComponent(thread), !wanted);
    // The board the thread opened on is the page's from now on: if it closes, the page lands from it (above).
    if (!wanted && shown) want(shown.id);
  }, [read.status, entering, shown?.id, thread, wanted]);
  // Back, forward and the list of conversations: the address is resolved above (Resolve), which hands down a new
  // `at` when it names this thread or one of its boards. Drawn alone, the page reads the address itself.
  useEffect(() => {
    if (at) return want(at.board);
    const back = () => want(address().board);
    addEventListener('popstate', back);
    return () => removeEventListener('popstate', back);
  }, [at]);
  const where = shown && !shown.closed ? placeOf(columns, shown.id) : undefined;
  const drawn = shown?.closed ? [{ board: shown, column: 0, floor: 0 }] : columns.flatMap((stack, column) => stack.map((board, floor) => ({ board, column, floor })));
  // The member had the board on screen (boards.visit, quiet): when it comes on screen, at most once a minute while it
  // stays, and when it leaves (another board, the tab hidden or closed, the page gone). What "moved since you were
  // there" compares with.
  const visiting = read.status === 'live' && !entering && shown && !shown.closed ? shown.id : undefined;
  // A board is visited only while the member can see it: one that became the board on screen in a hidden tab is not, so
  // its mark stays until they look. Going hidden, or leaving, is a visit only for a board that was really seen.
  useEffect(() => {
    if (!visiting) return;
    const visible = () => document.visibilityState !== 'hidden';
    let seen = false;
    const visit = () => void memberOperation('boards.visit', { board: visiting }).catch(() => {});
    const look = () => { if (visible()) { seen = true; visit(); } };
    const left = () => { if (seen) { seen = false; visit(); } };
    const changed = () => (visible() ? look() : left());
    look();
    const minute = setInterval(look, 60_000);
    document.addEventListener?.('visibilitychange', changed);
    addEventListener('pagehide', left);
    return () => { clearInterval(minute); document.removeEventListener?.('visibilitychange', changed); removeEventListener('pagehide', left); left(); };
  }, [visiting]);
  // Alt and an arrow move on the map; a move with nowhere to go does nothing. A field with words in it keeps its own
  // Alt+arrows (moving by word or line there).
  const moving = useRef<(direction: Direction) => void>(() => {});
  moving.current = (direction) => { const to = shown && !shown.closed ? moveFrom(columns, shown.id, direction) : undefined; if (to) want(to.id); };
  useEffect(() => {
    const key = (e: KeyboardEvent) => {
      const direction = ARROWS[e.key];
      if (!direction || !e.altKey || e.ctrlKey || e.metaKey || e.shiftKey) return;
      const field = e.target as (HTMLElement & { value?: string }) | null;
      if (field && (field.tagName === 'TEXTAREA' || field.tagName === 'INPUT' || field.isContentEditable) && (field.value ?? field.textContent ?? '') !== '') return;
      e.preventDefault();
      moving.current(direction);
    };
    addEventListener('keydown', key);
    return () => removeEventListener('keydown', key);
  }, []);
  // On a phone the map is behind a button (the owner, 2026-12-02): a swipe on the board is the board's own scrolling and
  // never a move. The button pulls the map up over the page; while it is up a swipe moves as the finger drags the map (a
  // swipe to the left brings the column on the right, a swipe down the board above), and it stays up until it is
  // dismissed: its Done, a tap beside it, Escape, or a room chosen.
  const [mapUp, setMapUp] = useState(false);
  const touch = useRef<{ x: number; y: number; at: number } | null>(null);
  const swiped = (e: TouchEvent<HTMLElement>) => {
    const start = touch.current, end = e.changedTouches[0];
    touch.current = null;
    if (!start || !end || Date.now() - start.at > 800) return;
    const dx = end.clientX - start.x, dy = end.clientY - start.y, ax = Math.abs(dx), ay = Math.abs(dy);
    if (Math.max(ax, ay) < 60 || Math.max(ax, ay) < 1.5 * Math.min(ax, ay)) return;
    const horizontal = ax > ay;
    moving.current(horizontal ? (dx < 0 ? 'right' : 'left') : (dy > 0 ? 'up' : 'down'));
  };
  useEffect(() => {
    if (!mapUp) return;
    const key = (e: KeyboardEvent) => { if (e.key === 'Escape') setMapUp(false); };
    addEventListener('keydown', key);
    return () => removeEventListener('keydown', key);
  }, [mapUp]);
  const rooms: Room[][] = columns.map((stack) => stack.map((b) => ({ id: b.id, title: boardName(all.find((x) => x.id === b.id)!), mark: b.mark })));
  // What the map's button says while the map is down: the strongest mark on a board that is not the one on screen.
  const elsewhere = strongest(rooms.flat().filter((r) => r.id !== shown?.id).map((r) => r.mark));
  // Everything not on screen is paused (the owner, 2026-11-27): only the board shown draws its bricks, so only it
  // holds live reads. The board the page is sliding away from keeps its bricks until the slide ends, so it does not
  // empty while it is still in view; where nothing moves it lets go at once.
  const [onScreen, setOnScreen] = useState<{ shown?: string; leaving?: string }>({ shown: shown?.id });
  if (onScreen.shown !== shown?.id) setOnScreen({ shown: shown?.id, leaving: reducedMotion() ? undefined : onScreen.shown });
  const arrived = useCallback(() => setOnScreen((now) => (now.leaving ? { shown: now.shown } : now)), []);
  useEffect(() => {
    if (!onScreen.leaving) return;
    const late = setTimeout(arrived, SLIDE_MS + 100);
    return () => clearTimeout(late);
  }, [onScreen.leaving, onScreen.shown, arrived]);
  const answers = useMemo(() => rememberedFor(member), [member]);
  // The conversation this page is open on, for the bricks that must not treat it as any other (./brick-kit.tsx, Here).
  const here = useMemo(() => ({ thread }), [thread]);
  // A tab that was hidden and is seen again asks for its bricks' data now. A board that comes back on screen needs
  // no asking: its bricks open their reads anew, and a selection's first answer never waits.
  useEffect(() => {
    const seen = () => { if (document.visibilityState === 'visible') refreshRelaxed(); };
    document.addEventListener?.('visibilitychange', seen);
    return () => document.removeEventListener?.('visibilitychange', seen);
  }, []);

  // Closing a board closes every board above it too; once loom has closed it, the page lands as the map says (above).
  const close = (b: Board) => void memberOperation('boards.close', { board: b.id }).catch(() => {});
  const change = useCallback((board: string, changes: object[]) => memberOperation('boards.change', { board, changes }).catch(() => {}), []);
  // A chip, and the command menu: last on the open board on screen, or a new board. The menu hears loom's refusal.
  const placing = useCallback((p: Place) => (shown && !shown.closed
    ? memberOperation('boards.change', { board: shown.id, changes: [{ change: 'place', ...p }] })
    : memberOperation('boards.open', { thread, place: p })), [shown, thread]);
  const place = useCallback((p: Place) => void placing(p).catch(() => {}), [placing]);

  const [ready, setReady] = useState(exists), [tail, setTail] = useState<ThreadTail>(emptyTail);
  // What is typed is the desktop's Comms draft for this member and conversation (../pieces/comms/drafts.ts): kept in
  // this browser's own storage only, so it comes back after a reload or another conversation, and the same words are
  // in the desktop's composer for this thread. It leaves the browser only as the message, on Send, and goes when loom
  // acknowledges that send; a send that fails keeps it, with the same id, so sending again cannot post it twice.
  const composer = useCommsDraft(member, thread), words = composer.value.text;
  const [busy, setBusy] = useState(false), [error, setError] = useState('');
  const [sheet, setSheet] = useState(false);
  useEffect(() => {
    if (exists) return;
    let live = true;
    memberOperation('comms.open', { thread, agent, title: 'Boards' }, thread.slice(3))
      .then(() => live && setReady(true)).catch(() => live && setError('Could not open the conversation.'));
    return () => { live = false; };
  }, [thread, agent, exists]);
  // Read, as Comms marks it: the conversation is on screen (not a closed sheet, not a hidden tab) and holds
  // something after the member's read mark. This is what makes "unread" in the list of conversations mean something.
  const log = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const mark = () => {
      if (ready && tail.status === 'live' && tail.last > tail.read && document.visibilityState !== 'hidden' && (log.current?.clientHeight ?? 0) > 0)
        void memberOperation('comms.change', { thread, change: 'read', seq: tail.last }).catch(() => {});
    };
    mark();
    document.addEventListener?.('visibilitychange', mark);
    return () => document.removeEventListener?.('visibilitychange', mark);
  }, [ready, thread, tail.status, tail.last, tail.read, sheet]);
  const sending = useRef(false);
  async function send(e: FormEvent) {
    e.preventDefault();
    const sent = composer.value, text = sent.text.trim();
    if (!text || !ready || sending.current) return;
    sending.current = true; setBusy(true); setError('');
    try {
      await memberOperation('comms.send', { thread, clientId: sent.id, words: text, shows: { board: shown?.id ?? null } });
      composer.acknowledged(sent); setSheet(true);
    } catch { setError('Delivery unconfirmed. Send the same message to retry.'); }
    finally { sending.current = false; setBusy(false); }
  }
  // A deploy while the page is open: when the live read comes back, see whether loom serves a newer page, and
  // take it once nothing typed would be lost. The board is a record and the address holds its id, so the new
  // page opens on the same board. This is how a brick that did not exist a minute ago gets drawn.
  const [stale, setStale] = useState(false);
  const newer = useCallback(() => void buildChanged().then((changed) => changed && setStale(true)), []);
  useEffect(() => { if (read.status === 'live') newer(); }, [read.status, newer]);
  useEffect(() => { if (stale && !words.trim() && !busy) location.reload(); }, [stale, words, busy]);
  const mood: FaceState = error ? 'error' : !ready || tail.status === 'connecting' ? 'thinking' : tail.working ? 'working' : tail.update ? 'talking' : 'idle';
  const status = error || (!ready ? 'Connecting…' : tail.working ? (tail.tool ? 'Working · ' + tail.tool.split(' → ').at(-1) : 'Working') : tail.update ? 'Has a reply for you' : 'Here when you need me.');
  const names = useAgentNames(), name = names(agent);
  usePageTitle(thread, tail.update);
  useNotifyWorker();
  // The open thread's title, said beside the presence: the same selection the panel's rename and archive read.
  const head = useDataQuery<{ thread: { id: string; title: string } | null }>(threadHeadQuery, { id: thread }, { keep: true });
  const title = head.status === 'live' && head.data?.thread?.id === thread ? head.data.thread.title : '';

  return (
    <main className="boards-page pair-workspace" data-board={drawn.length > 0}
      onClick={(e) => {
        const target = e.target instanceof Element ? e.target : null;
        const chip = target?.closest<HTMLElement>('[data-place]');
        if (chip) return place(JSON.parse(chip.dataset.place!) as Place);
        const link = target?.closest('a');
        const ticket = link && /^\?ticket=(t-\d+)$/i.exec(link.getAttribute('href') || '');
        if (ticket && !e.metaKey && !e.ctrlKey) { e.preventDefault(); place({ brick: 'ticket', params: { ticket: ticket[1].toLowerCase() } }); }
      }}>
      {drawn.length > 0 && (
        <section className="boards-stage" aria-label="Board">
          {/* The map's plane: each board in its room, a column to the right, a floor up; the plane slides to the one on screen. */}
          <div className="boards-map" style={{ transform: `translate(${-100 * (where?.column ?? 0)}%, ${100 * (where?.floor ?? 0)}%)` }} onTransitionEnd={(e) => { if (e.target === e.currentTarget) arrived(); }}>
            <Remembered.Provider value={answers}><Here.Provider value={here}>
            {drawn.map(({ board: b, column, floor }) => (
              <div key={b.id} className="boards-map-room" style={{ left: `${100 * column}%`, top: `${-100 * floor}%` }}>
                <BoardView board={b} live={b.id === shown?.id || b.id === onScreen.leaving} shown={b.id === shown?.id} onRemove={(id) => void change(b.id, [{ change: 'remove', placement: id }])}
                  onMaximize={(id) => void change(b.id, [{ change: 'maximize', placement: id }])}
                  onClose={() => close(b)} onLost={newer} stale={stale} />
              </div>
            ))}
            </Here.Provider></Remembered.Provider>
          </div>
          {open.length > 0 && (
            <>
              {/* A phone's way to the map; where there is room the map stands on the page and this is not drawn. */}
              <button type="button" className="boards-map-open" aria-expanded={mapUp} aria-label={['Map', elsewhere && `a board ${markWords[elsewhere]}`].filter(Boolean).join(', ')}
                data-mark={elsewhere ?? undefined} onClick={() => setMapUp(true)}>Map{elsewhere && <i aria-hidden="true" />}</button>
              <div className="boards-map-sheet" data-up={mapUp} onClick={(e) => { if (e.target === e.currentTarget) setMapUp(false); }}
                onTouchStart={(e) => { const p = e.touches[0]; touch.current = mapUp && e.touches.length === 1 && p ? { x: p.clientX, y: p.clientY, at: Date.now() } : null; }}
                onTouchEnd={swiped} onTouchCancel={() => { touch.current = null; }}>
                <Minimap columns={rooms} on={shown?.closed ? undefined : shown?.id} go={(id) => { want(id); setMapUp(false); }} />
                <button type="button" className="boards-map-done" onClick={() => setMapUp(false)}>Done</button>
              </div>
            </>
          )}
        </section>
      )}
      <section className="boards-talk" aria-label="Conversation" data-sheet={sheet} data-empty={!tail.last}>
        <div className="boards-top">
          <button type="button" className="boards-presence" aria-expanded={sheet} onClick={() => setSheet((open) => !open)}>
            <AgentFace agent={agent} state={mood} size={FACE.presence} />
            <span className="boards-who">
              <span className="boards-name">{name}</span>
              {/* One quiet line: which conversation this is, as plain words, then how the agent stands. */}
              <span className="boards-where">{title && <span className="boards-thread-title">{title}</span>}<span role="status">{status}</span></span>
            </span>
          </button>
          {/* Stop for the whole conversation, only while the agent is working in it (./threads.tsx, ThreadStop). */}
          <ThreadStop thread={thread} member={member} name={name} />
          {/* The one control, and Ctrl+K: the command menu (bricks, actions, conversations), then this one's rename and archive, and notifications. */}
          <CommandMenu thread={thread} visit={visit} place={placing} closeBoard={shown && !shown.closed ? () => close(shown) : undefined}>
            <ThreadHead thread={thread} member={member} visit={visit} />
            <Notify />
          </CommandMenu>
        </div>
        <BridgeReceipt thread={thread} agentName={names} />
        <div className="boards-log" ref={log}>
          <MessageScrollerProvider defaultScrollPosition="end" autoScroll>
            <MessageScroller>
              <MessageScrollerViewport preserveScrollOnPrepend aria-label="Conversation history">
                <MessageScrollerContent className="p-4">{ready && <TranscriptPage id={thread} visible onTail={setTail} />}</MessageScrollerContent>
              </MessageScrollerViewport>
              <MessageScrollerButton />
            </MessageScroller>
          </MessageScrollerProvider>
        </div>
        <form className="boards-ask" onSubmit={(e) => void send(e)}>
          <InputGroup>
            <InputGroupTextarea aria-label={'Message ' + name} placeholder="What are we doing now?" value={words} autoFocus
              onChange={(e) => composer.edit(e.target.value)}
              onKeyDown={(e) => { if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) { e.preventDefault(); e.currentTarget.form?.requestSubmit(); } }} />
            <InputGroupAddon align="block-end">
              <InputGroupButton className="ms-auto" type="submit" variant="default" size="icon-sm" aria-label="Send" disabled={busy || !ready || !words.trim()}><ArrowUpIcon /></InputGroupButton>
            </InputGroupAddon>
          </InputGroup>
        </form>
      </section>
      <span hidden>{member}</span>
    </main>
  );
}

/** Finds the thread the address names, or the member's own boards thread with the household's first agent. The
 * address is read again when the member goes back or forward or chooses another conversation. While the new address
 * is being resolved the page on screen stays as it is, untold: it is replaced only by another thread's page, and a
 * board of its own thread is handed to it. */
export function Resolve({ member }: { member: string }) {
  const [at, setAt] = useState(address);
  useEffect(() => {
    const read = () => setAt(address());
    moved.add(read); addEventListener('popstate', read);
    return () => { moved.delete(read); removeEventListener('popstate', read); };
  }, []);
  const home = useDataQuery<{ homeComms: { agents: string[] } | null }>('query BoardsHome{homeComms{agents}}');
  const board = useDataQuery<{ board: { thread: string } | null }>('query BoardThread($id:String!){board(id:$id){thread}}', { id: at.board ?? '' }, { pause: !at.board });
  const boardThread = at.board ? board.data?.board?.thread : undefined;
  const wanted = at.thread ?? boardThread;
  const named = useDataQuery<{ thread: { id: string; agent: string } | null }>('query BoardsThread($id:String!){thread:commsThread(id:$id){id agent}}',
    { id: wanted ?? '' }, { pause: !wanted });
  const shown = useRef<{ thread: string; agent: string; exists: boolean; at: At } | null>(null);
  const none = (words: string) => { shown.current = null; return <p role="status" className="p-6">{words}</p>; };
  const waiting = () => (shown.current ? <Page key={shown.current.thread} member={member} {...shown.current} /> : <p role="status" className="p-6">Opening…</p>);
  if (home.status === 'loading' || (at.board && board.status === 'loading')) return waiting();
  if (at.board && !boardThread) return none('There is nothing here.');
  if (wanted) {
    if (named.status === 'loading') return waiting();
    if (named.data?.thread?.id !== wanted) return none('There is nothing here.');
    if (shown.current?.at !== at) shown.current = { thread: wanted, agent: named.data.thread.agent, exists: true, at };
  } else {
    const agent = home.data?.homeComms?.agents[0];
    if (!agent) return none('No agent is available.');
    if (shown.current?.at !== at) shown.current = { thread: threadId('th:board-', [member, agent]), agent, exists: false, at };
  }
  return <Page key={shown.current!.thread} member={member} {...shown.current!} />;
}

function App() {
  const { session, message } = useSession();
  // What the page remembered of a member's bricks ends with their session.
  const viewer = session?.viewer?.id;
  useEffect(() => { if (!viewer) forgetAnswers(); }, [viewer]);
  // Signed out, the member signs in at loom's sign-in gate, which brings them back to this address after
  // (signin/gate-address.ts). In place of this address, so Back does not come here again.
  const signedOut = !!session && !session.viewer;
  useEffect(() => { if (signedOut) location.replace(gateFor(location.pathname)); }, [signedOut]);
  return session?.viewer ? <><Wear /><Resolve member={session.viewer.id} /></> : (
    <main className="p-6">
      <p>{signedOut ? 'Signing in…' : 'Connecting to Loom…'}</p>
      {message && <p role="status">{message}</p>}
    </main>
  );
}
createRoot(document.getElementById('root')!).render(<App />);
