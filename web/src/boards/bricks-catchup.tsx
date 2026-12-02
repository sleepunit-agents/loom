/** The `catchup` brick: the desktop's Work catch-up (web/src/pieces/work/catch-up.tsx) across every project the
 * member may read. It reads what the desktop reads, the same two root fields with the same arguments: the tickets
 * changed since a time, four a project at most, each with its latest comment (`projects { tasksByProject }`, the
 * desktop's WorkCatchUp), and the agents' latest updates on tickets, four a project (`projectActivityHighlights`,
 * the desktop's WorkPostedUpdates). The two are put together as the desktop puts them together: a ticket says the
 * newest of its update, its comment or what happened to it, and a ticket only an update names is listed too.
 *
 * The desktop's time is "since your last visit on this desktop", kept in the browser's storage. A board keeps nothing
 * there (docs/specs/boards.md, rule 3), so the time is the brick's parameter: the start of today, or of the day two
 * or six days before it, in the member's device zone, as the trend brick counts its days; or overnight, since the
 * latest 6:00 PM on the household's clock at or before an hour ago (overnightFrom), the household's zone read for it
 * (`tempoTimezone`) before anything else is asked. The time is worked out when the brick is drawn, and again when its
 * parameter changes.
 *
 * Who may read what is the tasks and projects rules' alone: `tasksByProject` is read under them, and
 * `projectActivityHighlights` lists updates only on tickets the member may read in projects they may read, from
 * sources they may read (core/conversations/project-posts.ts). Reads: both are live selections, relaxed as every
 * brick's are.
 *
 * The big form also leads with the period's numbers (`catchupNumbers`, src/core/data/catchup-numbers.ts): exact counts
 * of pull requests, review rounds, referee rulings, sessions, closed tickets and approval cards, each by its own table's
 * rule. A third live read, made in the big form only; while it loads nothing is drawn for it, and if it fails a line
 * says so and the rest of the catch-up is drawn as before. */
import { useState } from 'react';
import { catchupSince } from '../../../src/core/boards/bricks/catchup';
import { useDataQuery } from '../data/graphql';
import { Chip, Few, Lead, Loading, More, Note, Row, Rows, Section, Time, actorChip, count, words, type Params } from './brick-kit';
import type { Form } from './layout';

type Since = (typeof catchupSince)[number];
export type CatchupTicket = {
  id: string; title: string; changedAt: string; createdAt: string; startedAt: string | null; closedAt: string | null;
  status: string; closeReason: string | null; ask: string | null; taskCommentsByTask: { at: string; actor: string; text: string }[];
};
export type CatchupProject = { id: string; name: string; lifecycle: string; tasksByProject: CatchupTicket[] };
export type CatchupPost = { project: string; task: string; title: string; id: string; at: string; agent: string; words: string };
/** One line of the catch-up: a ticket, when it last moved, and what moved it. `agent` is the agent whose update it is. */
export type CatchupItem = { id: string; title: string; at: string; agent: string | null; words: string };

/** The desktop's two selections, by the brick's own names. */
export const catchupQuery = `query BrickCatchUp($since:String!) {
  projects(orderBy:{name:{direction:asc,priority:1},id:{direction:asc,priority:0}}) {
    id name lifecycle
    tasksByProject(where:{changedAt:{gte:$since}},orderBy:{changedAt:{direction:desc,priority:1},id:{direction:asc,priority:0}},limit:4) {
      id title changedAt createdAt startedAt closedAt status closeReason ask
      taskCommentsByTask(orderBy:{seq:{direction:desc,priority:0}},limit:1){at actor text}
    }
  }
}`;
export const catchupPostsQuery = `query BrickCatchUpPosts($since:String!){
  projectActivityHighlights(project:null,since:$since){project task title id at agent words}
}`;
/** The period's numbers (src/core/data/catchup-numbers.ts): exact counts, each by its own table's rule. */
export type CatchupNumbers = {
  /** The period the counts are for, as asked: a remembered answer for another period is not drawn under this one. */
  since: string;
  pullsOpened: number; pullsMerged: number; reviews: number; reviewsClear: number; reviewsBlocking: number; reviewsNone: number;
  rulings: number; rulingsShip: number; rulingsFix: number;
  sessions: number; sessionsDone: number; sessionsFailed: number; sessionsStopped: number; sessionsRunning: number;
  ticketsClosed: number; approvalsAnswered: number; approvalsPending: number;
};
export const catchupNumbersQuery = `query BrickCatchUpNumbers($since:String!){
  catchupNumbers(since:$since){since pullsOpened pullsMerged reviews reviewsClear reviewsBlocking reviewsNone rulings rulingsShip rulingsFix
    sessions sessionsDone sessionsFailed sessionsStopped sessionsRunning ticketsClosed approvalsAnswered approvalsPending}
}`;

const days: Record<Exclude<Since, 'overnight'>, number> = { today: 1, '3-days': 3, '7-days': 7 };
const sinceWords: Record<Since, { label: string; lead: string }> = {
  today: { label: 'Today', lead: 'today' }, overnight: { label: 'Overnight', lead: 'overnight' },
  '3-days': { label: '3 days', lead: 'in 3 days' }, '7-days': { label: '7 days', lead: 'in 7 days' },
};
/** The wall clock in `zone` (the reader's own when none) at `ms`. */
function wall(ms: number, zone?: string) {
  const parts = Object.fromEntries(new Intl.DateTimeFormat('en-US', { timeZone: zone, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit' }).formatToParts(new Date(ms)).map((p) => [p.type, p.value]));
  return { y: +parts.year, m: +parts.month, d: +parts.day, h: +parts.hour % 24, mi: +parts.minute, s: +parts.second };
}
/** The instant a wall time in `zone` is: the zone's offset taken at a first guess, then again at the answer, so a
 * change of clocks between them is allowed for. */
function instantOf(y: number, m: number, d: number, h: number, zone?: string): number {
  const asUtc = Date.UTC(y, m - 1, d, h);
  const offset = (ms: number) => { const w = wall(ms, zone); return Date.UTC(w.y, w.m - 1, w.d, w.h, w.mi, w.s) - Math.floor(ms / 1000) * 1000; };
  const guess = asUtc - offset(asUtc);
  return asUtc - offset(guess);
}
/** `overnight`: the latest 6:00 PM on the household's clock (`zone`) that is at or before an hour ago. So at 7 AM, or
 * at 6:30 PM, it is 6 PM yesterday; from 7 PM on it is 6 PM today. The hour keeps a catch-up opened at 6:05 PM from
 * covering five minutes. */
export function overnightFrom(now: number, zone?: string): string {
  const w = wall(now - 3_600_000, zone);
  return new Date(instantOf(w.y, w.m, w.d - (w.h >= 18 ? 0 : 1), 18, zone)).toISOString();
}
/** The first moment of the day `days - 1` days before the day `now` is in, in the reader's own time; for `overnight`,
 * overnightFrom on the household's clock (`zone`). */
export function catchupFrom(now: number, since: Since, zone?: string): string {
  if (since === 'overnight') return overnightFrom(now, zone);
  const d = new Date(now);
  return new Date(d.getFullYear(), d.getMonth(), d.getDate() - (days[since] - 1)).toISOString();
}
export const catchupZoneQuery = `query BrickCatchUpZone { tempoTimezone }`;

/** The period in words, on the clock of `zone` (the reader's own when none): "since 12:00 AM today", "since 6:00 PM
 * yesterday", "since 12:00 AM Mon, Nov 24". */
export function catchupPeriod(from: string, now: number, zone?: string): string {
  const start = new Date(from), time = start.toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit', timeZone: zone });
  const dayOf = (ms: number) => { const w = wall(ms, zone); return Date.UTC(w.y, w.m - 1, w.d) / 86400000; };
  const back = dayOf(now) - dayOf(start.getTime());
  return `since ${time} ${back === 0 ? 'today' : back === 1 ? 'yesterday' : start.toLocaleDateString(undefined, { weekday: 'short', month: 'short', day: 'numeric', timeZone: zone })}`;
}
/** `still`: a figure of what is so now as well as what happened (a session still running, a card still waiting), shown on a quiet night too. */
type Tile = { n: number; label: string; detail?: string; place?: { brick: string; params: Params }; still?: boolean };
/** The tiles, in the order a night is told: what merged, how it was reviewed, the work that ran, what closed, and what was answered. */
export function catchupTiles(c: CatchupNumbers): Tile[] {
  const parts = (pairs: [number, string][]) => pairs.filter(([n]) => n > 0).map(([n, w]) => `${n} ${w}`).join(' · ') || undefined;
  return [
    { n: c.pullsMerged, label: c.pullsMerged === 1 ? 'PR merged' : 'PRs merged', detail: `${c.pullsOpened} opened` },
    { n: c.reviews, label: c.reviews === 1 ? 'review round' : 'review rounds', detail: parts([[c.reviewsClear, 'clear'], [c.reviewsBlocking, 'blocking'], [c.reviewsNone, 'no verdict']]) },
    { n: c.rulings, label: c.rulings === 1 ? 'referee ruling' : 'referee rulings', detail: parts([[c.rulingsShip, 'ship'], [c.rulingsFix, 'fix']]) },
    { n: c.sessions, label: c.sessions === 1 ? 'session' : 'sessions', detail: parts([[c.sessionsDone, 'done'], [c.sessionsFailed, 'failed'], [c.sessionsStopped, 'stopped'], [c.sessionsRunning, 'running']]), still: true },
    { n: c.ticketsClosed, label: c.ticketsClosed === 1 ? 'ticket closed' : 'tickets closed' },
    { n: c.approvalsAnswered, label: c.approvalsAnswered === 1 ? 'approval answered' : 'approvals answered', place: { brick: 'approvals', params: { state: 'answered' } } },
    { n: c.approvalsPending, label: c.approvalsPending === 1 ? 'approval waiting' : 'approvals waiting', place: { brick: 'approvals', params: { state: 'pending' } }, still: true },
  ];
}
/** Nothing happened in the period: every figure but the cards still waiting, and the sessions still running, is nought. */
const quiet = (c: CatchupNumbers) => !c.pullsOpened && !c.pullsMerged && !c.reviews && !c.rulings && !c.ticketsClosed && !c.approvalsAnswered
  && c.sessions === c.sessionsRunning;
function Numbers({ read, from, period, since }: { read: { status: string; data?: { catchupNumbers: CatchupNumbers | null } | null }; from: string; period: string; since: Since }) {
  if (read.status === 'loading') return null;
  const c = read.status === 'live' ? read.data?.catchupNumbers : null;
  if (!c) return <Note>The numbers are unavailable.</Note>;
  // The read keeps its last answer while a new period's is fetched (`keep`): another period's counts are never drawn
  // under this period's words, so until this period's answer comes nothing is drawn, as while loading.
  if (c.since !== from) return null;
  const tile = (t: Tile) => {
    const body = <><span className="board-tile-n board-number">{t.n}</span><span className="board-tile-label">{t.label}</span>{t.detail && <span className="board-tile-detail">{t.detail}</span>}</>;
    return <li key={t.label}>{t.place ? <button type="button" className="board-tile" data-place={JSON.stringify(t.place)}>{body}</button> : <div className="board-tile">{body}</div>}</li>;
  };
  const tiles = catchupTiles(c), still = tiles.filter((t) => t.still && t.n > 0);
  return (
    <section className="board-numbers" aria-label={`Numbers ${period}`}>
      <p className="board-numbers-period">{period[0].toUpperCase() + period.slice(1)}</p>
      {quiet(c) ? (
        <>
          <Note>{since === 'today' || since === 'overnight' ? 'Quiet night — nothing happened' : `Quiet — nothing happened ${sinceWords[since].lead}`}</Note>
          {still.length > 0 && <ul className="board-tiles">{still.map(tile)}</ul>}
        </>
      ) : <ul className="board-tiles">{tiles.map(tile)}</ul>}
    </section>
  );
}

const excerpt = (text: string) => { const line = text.trim().replace(/\s+/g, ' '); return line.length > 220 ? line.slice(0, 217) + '…' : line; };
/** What a ticket's change was, in the desktop's words (catch-up.tsx, `headline`). */
function headline(t: CatchupTicket, since: string, post?: CatchupPost): { agent: string | null; words: string } {
  const latest = t.taskCommentsByTask[0];
  if (t.status === 'closed' && t.closedAt === t.changedAt) {
    if (!t.closeReason) return { agent: null, words: 'Closed' };
    if (t.closeReason === 'cancelled') return { agent: null, words: 'Cancelled' };
    if (t.closeReason !== 'done') return { agent: null, words: 'Closed · ' + excerpt(t.closeReason) };
    const note = latest && latest.at > since ? latest : undefined;
    if (post && (!note || post.at >= note.at)) return { agent: post.agent, words: 'Completed · ' + excerpt(post.words) };
    return { agent: null, words: note ? `Completed · ${note.actor} · ${excerpt(note.text)}` : 'Completed' };
  }
  if (latest && latest.at > since) return { agent: null, words: `${latest.actor} · ${excerpt(latest.text)}` };
  if (t.ask) return { agent: null, words: t.ask };
  if (t.startedAt === t.changedAt) return { agent: null, words: 'Work started' };
  if (t.createdAt === t.changedAt) return { agent: null, words: 'Ticket opened' };
  return { agent: null, words: 'Ticket updated' };
}
/** Each project with something since `since`, its tickets newest first, as the desktop puts its two reads together.
 * A removed project is left out, as the desktop leaves it out. Pure. */
export function catchupItems(projects: readonly CatchupProject[], posts: readonly CatchupPost[], since: string): { project: CatchupProject; items: CatchupItem[] }[] {
  const byProject = new Map<string, CatchupPost[]>();
  for (const p of posts) byProject.set(p.project, [...(byProject.get(p.project) ?? []), p]);
  return projects.filter((p) => p.lifecycle !== 'removed').map((project) => {
    const updates = new Map((byProject.get(project.id) ?? []).map((p) => [p.task, p]));
    const items = new Map<string, CatchupItem>();
    for (const t of project.tasksByProject) {
      if (!(t.changedAt >= since) && !updates.has(t.id)) continue;
      const post = updates.get(t.id), closing = t.status === 'closed' && t.closedAt === t.changedAt;
      if (post && (post.at > t.changedAt || (!closing && post.at === t.changedAt))) items.set(t.id, { id: t.id, title: t.title, at: post.at, agent: post.agent, words: excerpt(post.words) });
      else items.set(t.id, { id: t.id, title: t.title, at: t.changedAt, ...headline(t, since, post) });
    }
    for (const p of updates.values()) if (!items.has(p.task)) items.set(p.task, { id: p.task, title: p.title, at: p.at, agent: p.agent, words: excerpt(p.words) });
    return { project, items: [...items.values()].sort((a, b) => b.at.localeCompare(a.at) || a.id.localeCompare(b.id)) };
  }).filter((g) => g.items.length);
}

const projectChip = (p: { id: string; name: string }) => <Chip place={{ brick: 'project', params: { project: p.id } }}>{p.name}</Chip>;
const line = (t: CatchupItem, project?: string) => (
  <Row key={t.id} place={{ brick: 'ticket', params: { ticket: t.id } }} title={<>{t.title} <span className="font-mono board-row-ref">{t.id}</span></>}
    meta={<>{project && <>{project} · </>}{t.words}</>} end={<Time at={t.at} />}>{t.agent ? actorChip('agent', t.agent) : undefined}</Row>
);

export function Catchup({ params, form }: { params: Params; form: Form }) {
  const since: Since = (catchupSince as readonly string[]).includes(words(params.since)) ? (words(params.since) as Since) : 'today';
  // The clock is read when the brick is drawn and again when its period changes, so a period chosen later (Overnight
  // at 7:10 PM on a brick drawn at 6:50 PM) is worked out from then, not from when the brick was first drawn.
  const [clock, setClock] = useState(() => ({ since, now: Date.now() }));
  if (clock.since !== since) setClock({ since, now: Date.now() });
  const now = clock.since === since ? clock.now : Date.now();
  // Overnight is on the household's clock, read only for it; until it is known nothing else is asked. If it cannot be
  // read, the reader's own clock is used, as for the other times.
  const overnight = since === 'overnight';
  const zoned = useDataQuery<{ tempoTimezone: string | null }>(catchupZoneQuery, {}, { keep: true, pause: !overnight });
  const waiting = overnight && zoned.status === 'loading';
  const zone = overnight && zoned.status === 'live' ? zoned.data?.tempoTimezone ?? undefined : undefined;
  const from = waiting ? '' : catchupFrom(now, since, zone);
  const changed = useDataQuery<{ projects: CatchupProject[] | null }>(catchupQuery, { since: from }, { keep: true, pause: waiting });
  const posted = useDataQuery<{ projectActivityHighlights: CatchupPost[] | null }>(catchupPostsQuery, { since: from }, { keep: true, pause: waiting });
  const big = form === 'primary', head = sinceWords[since];
  // The numbers are drawn in the big form only, so only it reads them.
  const numbers = useDataQuery<{ catchupNumbers: CatchupNumbers | null }>(catchupNumbersQuery, { since: from }, { keep: true, pause: !big || waiting });
  const others = big && (
    <div className="board-meta">
      {!waiting && <span>Since {new Date(from).toLocaleDateString(undefined, { weekday: 'short', month: 'short', day: 'numeric', timeZone: zone })}</span>}
      {catchupSince.filter((s) => s !== since).map((s) => <Chip key={s} place={{ brick: 'catchup', params: { since: s } }}>{sinceWords[s].label}</Chip>)}
    </div>
  );
  if (changed.status === 'loading' || posted.status === 'loading') return big ? <>{others}<Loading /></> : <Loading />;
  if (changed.status !== 'live' || !changed.data?.projects) return big ? <>{others}<Note>The catch-up is unavailable.</Note></> : <Note>The catch-up is unavailable.</Note>;
  // The updates are a second read: without them the changed tickets are still shown, as on the desktop.
  const postsLive = posted.status === 'live' && !!posted.data?.projectActivityHighlights;
  const groups = catchupItems(changed.data.projects, postsLive ? posted.data!.projectActivityHighlights! : [], from);
  const all = groups.flatMap((g) => g.items.map((item) => ({ item, project: g.project }))).sort((a, b) => b.item.at.localeCompare(a.item.at) || a.item.id.localeCompare(b.item.id));
  const total = all.length ? `${count(all.length, 'ticket')} moved ${head.lead}` : `Nothing moved ${head.lead}`;
  const noPosts = !postsLive && <Note>Agent updates are unavailable.</Note>;
  if (form === 'compact') return <p className="board-brief">{total}{all.length ? ` in ${count(groups.length, 'project')}` : ''}</p>;
  const none = <Note>No ticket you can read has changed {head.lead}.</Note>;
  if (!big) return (
    <>
      {all.length ? <Few of={all} first={5} fit>{(shown, hidden) => <><Rows>{shown.map((a) => line(a.item, a.project.name))}</Rows><More n={hidden} /></>}</Few> : none}
      {noPosts}
    </>
  );
  return (
    <>
      <Lead>{total}</Lead>
      {others}
      <Numbers read={numbers} from={from} period={catchupPeriod(from, now, zone)} since={since} />
      {noPosts}
      {groups.length ? groups.map(({ project, items }) => (
        <Section key={project.id} title={project.name}>
          <Rows label={`${project.name} updates`}>{items.slice(0, 3).map((t) => line(t))}</Rows>
          <div className="board-meta">{projectChip(project)}{items.length > 3 && <span>More moved in {project.name}</span>}</div>
        </Section>
      )) : none}
    </>
  );
}
