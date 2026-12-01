import {lastChangeAnswer,loopStopCard,loopStopRecord,movedLoopCard} from '../../apps/approval-answer.js';
import {mergeTargetFor} from '../../apps/merge-target.js';
/** Loom's own review loop for a pull request (docs/runtime/worker.md, "Frozen reviews", "The review loop"): the build
 * session asks frozen reviews of its own change, fixes and asks again, and loom measures whether the rounds converge:
 * the same problems whittled down, or new ones each round (`trend`). When a round churns, or the rounds stop converging
 * from the third, or after REVIEW_ROUNDS_MAX rounds, loom calls a referee in a model family that has not reviewed the
 * change yet. A CLEAR or a referee SHIP on the head being merged, with CI green, is the session's
 * allowance to merge; a change with a schema migration, or a second referee FIX, is an approval for an owner instead.
 *
 * Everything here reads loom's own records (the rounds, the change, its files and jobs) and decides nothing from the
 * reviewer's words but the counts loom took from them when the round was filed, the change's files they cite
 * (CITED_FILES) and the verdict line. */
import { and, asc, eq, inArray, isNull, like, sql } from 'drizzle-orm';
import type { DataDatabase } from '../data/database.js';
import { approvals, approvalRecord, changeFiles, changeReviewRounds as rounds, changes, changeTasks, conversations, conversationTasks, frozenReviewResults, inbox, jobs, messages } from '../data/schema.js';
import { BUILD_ROLE, NO_SECOND_FAMILY, reviewThread, reviewRequest } from './review-place.js';
import { sessionPulls, wakeFacts } from './wakes.js';
import { handoffEnvelope } from './handoff-words.js';
import { REFEREE_FINDINGS_BYTES } from './review-brief.js';
import type { WordsKey } from './words.js';

export { BUILD_ROLE };

/** A model family: whose models a harness runs. A family is judged by the harness a job actually ran on (jobs.harness,
 * written when it was placed), so it is what the reviewer was, never what was asked for. */
const HARNESS_FAMILY: Readonly<Record<string, string>> = Object.freeze({ claude: 'claude', codex: 'codex', agy: 'gemini' });
/** The families loom knows, in the order it tries them when nothing else orders them. */
export const FAMILIES: readonly string[] = Object.freeze(['claude', 'codex', 'gemini']);
export function familyOf(harness: string | null | undefined): string | null {
  if (!harness || harness === 'house-program') return null;
  return HARNESS_FAMILY[harness] ?? harness;
}

/** The words of a `Co-Authored-By` trailer that name a family, as HARNESS_FAMILY names one by its harness: the
 * harness itself (`Codex`, `agy`), the family (`Claude`, `Gemini`), or the models it runs (`GPT-6`, which Codex runs),
 * read from the name's first word; or the address of the family's maker (`noreply@anthropic.com`,
 * `noreply@openai.com`). Anything else (a person, another tool) names no family. */
const TRAILER_NAME: Readonly<Record<string, string>> = Object.freeze({ ...HARNESS_FAMILY, gemini: 'gemini', gpt: 'codex' });
const TRAILER_DOMAIN: Readonly<Record<string, string>> = Object.freeze({ 'anthropic.com': 'claude', 'openai.com': 'codex' });
const CO_AUTHOR = /^co-authored-by:\s*(.*?)\s*(?:<([^<>\s]*)>)?\s*$/i;
/** The families one commit message's `Co-Authored-By` trailers name, read from its trailer block (its last paragraph,
 * as git reads trailers), so a trailer quoted in the body is not one. */
export function trailerFamilies(message: string): string[] {
  const block = message.replace(/\r\n?/g, '\n').trimEnd().split(/\n[ \t]*\n/).at(-1) ?? '';
  const found = new Set<string>();
  for (const line of block.split('\n')) {
    const trailer = CO_AUTHOR.exec(line.trim());
    if (!trailer) continue;
    const word = (/^[a-z]+/i.exec(trailer[1])?.[0] ?? '').toLowerCase();
    const domain = trailer[2]?.split('@')[1]?.toLowerCase() ?? '';
    const family = (Object.hasOwn(TRAILER_NAME, word) ? TRAILER_NAME[word] : undefined) ?? (Object.hasOwn(TRAILER_DOMAIN, domain) ? TRAILER_DOMAIN[domain] : undefined);
    if (family) found.add(family);
  }
  return [...found];
}
/** The author's family by a change's commits, oldest first: that of the most recent commit whose trailers name one.
 * A commit naming two families says no one family wrote it, so the family is not known (null), as it is when no commit
 * names one. */
export function commitFamily(messages: readonly string[]): string | null {
  for (const message of [...messages].reverse()) {
    const families = trailerFamilies(message);
    if (families.length) return families.length === 1 ? families[0] : null;
  }
  return null;
}

/** The findings of one answer, counted by severity. */
export interface Severity { critical: number; major: number; minor: number; nit: number }
/** A severity word: exactly one of the four, in any case, and a whole word. A letter, a digit or `-` after it, or `_`
 * joining it to more of a word, makes it another word (`MAJOR-ish`, `NIT-picky`, `Nitpick`, `major_issue`), which is not a
 * finding. Underscores closing emphasis (`_Major_`, `__MAJOR__:`) end the word like `*` does. */
const SEVERITY = /^(critical|major|minor|nit)(?!_*[\p{L}\p{N}-])/iu;
/** An explicit absence after a severity word: no finding (findingLines). Anchored at both ends, so a description that
 * only starts with one of these words (`nothing guards the rate`, `None of the retries`) is still a finding. */
const NONE = /^(?:(?:issues?|findings?)\s*:\s*)?\(?(?:none(?:\s+(?:found|identified))?|no\s+(?:issues?|findings?|problems?)(?:\s+(?:found|identified))?|nothing(?:\s+(?:found|identified|to\s+report))?|n\/a|0)\)?[.!]?\s*$/iu;
/** The longest finding line loom keeps for a referee; a longer one is cut, saying so, and never dropped. */
export const FINDING_LINE_MAX = 400;
/** `full`: the whole line, when `line` was cut at FINDING_LINE_MAX (the churn measure reads its citations from all of it). */
export interface Finding { severity: keyof Severity; line: string; full?: string }
/** An answer's findings: a finding is a line whose first word, past a list mark, a heading mark or emphasis, is a
 * severity word (combinations of those marks are allowed; SEVERITY: `**Major**` and `major:` are, `MAJOR-ish` is not).
 * Lines inside a fenced block, quoted lines
 * (`>`, `|`) and the verdict line are not findings. It is loom's measure of the answer, not the reviewer's word: a
 * reviewer that lists its findings in another shape is counted as having none of that shape. File-first lines and
 * `Finding 1 — MAJOR` headings are not supported. A severity followed by an explicit absence (`none`, `none identified`, `n/a`, `0`,
 * `issues: none found`, `No issues found`, `no findings`, `nothing`) is no finding (NONE). */
export function findingLines(answer: string): Finding[] {
  const found: Finding[] = [];
  let fenced = false;
  for (const raw of answer.split(/\r\n|\n|\r/)) {
    const line = raw.trim();
    if (/^(```|~~~)/.test(line)) { fenced = !fenced; continue; }
    if (fenced || line.startsWith('>') || line.startsWith('|')) continue;
    // Peel one mark at a time so emphasis can wrap numbering and lists can contain headings.
    const word = line.replace(/^(?:(?:[-*+]\s+|\d+[.)](?=\s|[*_`])\s*|#{1,6}\s+)|[\s*_`[(])+/u, '');
    const severity = SEVERITY.exec(word)?.[1];
    const rest = severity ? word.slice(severity.length).replace(/^[*_`\])\s:–—-]+/u, '') : '';
    const none = NONE.test(rest.replace(/[*_`]+$/u, '').trimEnd());
    if (severity && !none) found.push({ severity: severity.toLowerCase() as keyof Severity,
      ...(line.length > FINDING_LINE_MAX ? { line: line.slice(0, FINDING_LINE_MAX) + ' [cut by loom]', full: line } : { line }) });
  }
  return found;
}
/** Count an answer's findings by severity (findingLines). */
export function severityCounts(answer: string): Severity {
  const counts: Severity = { critical: 0, major: 0, minor: 0, nit: 0 };
  for (const finding of findingLines(answer)) counts[finding.severity]++;
  return counts;
}


/** Loom's churn measure (t-2483): what each CRITICAL or MAJOR finding of a round cites, as the change's own files, so
 * the next round can be told apart as the same problems whittled down or new ones each time. It is kept as a line of the
 * round's `findings` (loom's own words on the round, never the reviewer's), after the counts, one list a finding in the
 * order the reviewer gave them. Only paths of the change's own files are kept (`changeFiles`, which loom already holds
 * unsealed), so the line says nothing of the reviewer's words. A round with no CRITICAL or MAJOR finding has no line. */
export const CITED_FILES = 'Files of the change its CRITICAL and MAJOR findings cite, one list a finding (loom\'s churn measure): ';
/** A character that may continue a path-like word (citedFiles): a path is cited only where none touches it. */
const PATH_CHAR = /[\p{L}\p{N}._\/-]/u;
/** The change's files a finding line cites. First every changed path is looked for whole in the line, longest first,
 * so a path a word cannot hold (`src/routes/[id].ts`, `docs/a b.md`, `lib/c++.h`) is still cited: where it stands
 * with no path character against either end (a leading `./` and a trailing `.` allowed), it cites that file, and that
 * stretch of the line is then read no further, so `a.ts` inside a cited `src/a.ts` or `aa.ts` cites nothing. Then each
 * path-like word of what is left (a run of letters, digits, `.`, `_`, `/` and `-`; a frozen-copy prefix
 * `/review/tree/` and a leading `./` dropped, a trailing `.` too) cites the file whose path in the repository it is
 * exactly; a word that is no such path, and has no directory, cites the one file of the change with that name, when
 * exactly one has it and the name has an extension. An exact path always wins: `index.ts:12`, with both `index.ts`
 * and `src/index.ts` changed, cites `index.ts`; a name several files share and none is exactly cites none of them. A
 * word ending another directory's path (`lib/x.ts` for `src/x.ts`) cites nothing. */
export function citedFiles(line: string, paths: readonly string[]): string[] {
  const exact = new Set(paths), byName = new Map<string, string[]>();
  for (const path of paths) { const name = path.slice(path.lastIndexOf('/') + 1); byName.set(name, [...byName.get(name) ?? [], path]); }
  const cited = new Set<string>();
  let text = line.replaceAll('/review/tree/', ' ');
  const free = (at: number) => at < 0 || at >= text.length || !PATH_CHAR.test(text[at]);
  for (const path of [...exact].filter(Boolean).sort((a, b) => b.length - a.length)) {
    for (let at = text.indexOf(path); at >= 0; at = text.indexOf(path, at + 1)) {
      const end = at + path.length;
      const before = free(at - 1) || (text.slice(at - 2, at) === './' && free(at - 3));
      const after = free(end) || (text[end] === '.' && free(end + 1));
      if (!before || !after) continue;
      cited.add(path);
      text = text.slice(0, at) + ' '.repeat(path.length) + text.slice(end);
    }
  }
  for (const raw of text.match(/[\p{L}\p{N}._\/-]+/gu) ?? []) {
    const word = raw.replace(/^\.\//, '').replace(/\.+$/, '');
    if (exact.has(word)) cited.add(word);
    else if (!word.includes('/') && word.includes('.') && byName.get(word)?.length === 1) cited.add(byName.get(word)![0]);
  }
  return [...cited].sort();
}
/** The cited files of each CRITICAL and MAJOR finding of an answer's finding lines, in order (citedFiles). */
export function blockingCitations(found: readonly Finding[], paths: readonly string[]): string[][] {
  return found.filter(finding => finding.severity === 'critical' || finding.severity === 'major').map(finding => citedFiles(finding.full ?? finding.line, paths));
}
/** The line loom adds to a round's `findings` (CITED_FILES), or nothing for a round with no CRITICAL or MAJOR finding. */
export const citedLine = (cited: readonly (readonly string[])[]) => cited.length ? '\n' + CITED_FILES + JSON.stringify(cited) : '';
/** A round's citations read back from its `findings`: undefined when it has no line (a round filed before the measure). */
export function readCited(findings: string | null | undefined): string[][] | undefined {
  const at = findings?.lastIndexOf('\n' + CITED_FILES) ?? -1;
  if (at < 0) return;
  try {
    const parsed: unknown = JSON.parse(findings!.slice(at + 1 + CITED_FILES.length).split('\n')[0]);
    return Array.isArray(parsed) && parsed.every(one => Array.isArray(one) && one.every(path => typeof path === 'string')) ? parsed as string[][] : undefined;
  } catch { return; }
}
/** The paths of a change's files at `head`, as loom read them; undefined when loom cannot show the list is `head`'s.
 * Loom keeps one file list a change, and only ever the current head's (apps/changes.ts drops it when a read moves the
 * head without files), so it is `head`'s exactly when the change's head is still `head` and the list is not empty.
 * A review of a head the change has moved from, or whose files loom has not read, has unknown citations: never matched
 * against another head's files. */
export function changePaths(db: DataDatabase, change: string, head: string): string[] | undefined {
  const current = db.select({ head: changes.headCommit }).from(changes).where(eq(changes.id, change)).get()?.head;
  if (current !== head) return;
  const paths = db.select({ path: changeFiles.path }).from(changeFiles).where(eq(changeFiles.change, change)).all().map(row => row.path);
  return paths.length ? paths : undefined;
}

/** A referee's ruling, by the same rule as a reviewer's verdict: the last line alone, exactly `VERDICT: SHIP` or
 * `VERDICT: FIX`. Anything else is no ruling. */
export function replyRuling(reply: string): 'SHIP' | 'FIX' | undefined {
  const last = reply.trimEnd().split('\n').at(-1)?.trimEnd();
  return last === 'VERDICT: SHIP' ? 'SHIP' : last === 'VERDICT: FIX' ? 'FIX' : undefined;
}

// This first line belongs to the frozen-result writer. Read it only with that job's filed frozen receipt.
export const RELEASED_REVIEW_STOP = 'Loom released this review stop because its commit was no longer the open pull request head.';
type Round = { skipped: boolean; released: boolean; cited?: string[][] } & Pick<typeof rounds.$inferSelect, 'job' | 'kind' | 'step' | 'seat' | 'verdict' | 'ruling' | 'critical' | 'major' | 'minor' | 'nit' | 'family' | 'headCommit' | 'requestedAt' | 'completedAt'>;
/** One step of the loop: a request, with its one round (two for a high tier). */
export interface Step {
  step: number; kind: 'review' | 'referee'; head: string; requestedAt: string; pending: boolean;
  /** A review's: CLEAR only when every seat said CLEAR; NONE when any seat gave no verdict. A referee's: its ruling. */
  outcome: 'CLEAR' | 'BLOCKING' | 'SHIP' | 'FIX' | 'NONE' | null;
  /** The larger count of its seats for each severity: two reviewers mostly find the same things. */
  severity: Severity;
  /** The families of the seats that gave a verdict (a referee: a ruling). A seat that gave none did not review it. */
  families: string[];
  /** What each of its CRITICAL and MAJOR findings cites of the change's files, its seats' lists together (CITED_FILES).
   * Undefined when loom cannot tell: a seat with such findings was filed before the measure. */
  cited?: string[][];
  /** A stop on this stretch was withdrawn when the pull moved on. */
  released?: boolean;
}
/** The steps asked for whose job loom has not formed yet: a request is a step from the write that accepts it, so two
 * requests can never share one. Read from the request's own conversation (its place names the step: review-place.ts,
 * reviewLoop), while its brief still waits to become a job; once the job is formed, its round row is the step. A
 * request whose brief no longer waits and that has no job will never run, and holds no step. */
function reservedSteps(db: DataDatabase, change: string): { step: number; kind: 'review' | 'referee'; head: string; requestedAt: string }[] {
  const asked = db.select({ id: conversations.id, venue: conversations.venue, place: conversations.place, startedAt: conversations.startedAt }).from(conversations)
    .leftJoin(jobs, eq(jobs.conversation, conversations.id))
    .where(and(eq(conversations.venue, 'handoff'), like(conversations.place, '["codex-review",%'), sql`instr(${conversations.place}, ${change}) > 0`, isNull(jobs.id))).all();
  return asked.flatMap(cv => {
    const request = reviewRequest(cv);
    if (!request?.loop || request.target?.change !== change) return [];
    const waiting = db.select({ id: inbox.id }).from(inbox).where(and(eq(inbox.conversation, cv.id), eq(inbox.source, 'handoff'), eq(inbox.state, 'waiting'), isNull(inbox.job))).limit(1).get();
    return waiting ? [{ step: request.loop.step, kind: request.loop.kind, head: request.target.head, requestedAt: cv.startedAt }] : [];
  });
}
/** `filing`: a round being filed now, read as it will be once filed (review-result.ts tells the asker of the loop in the
 * words it seals before the write that files the round). */
export type Filing = Pick<Round, 'job' | 'verdict' | 'ruling' | 'critical' | 'major' | 'minor' | 'nit' | 'family' | 'cited'>;
export function loopSteps(db: DataDatabase, change: string, filing?: Filing): Step[] {
  const read: Round[] = db.select({ findings: rounds.findings, job: rounds.job, kind: rounds.kind, step: rounds.step, seat: rounds.seat, verdict: rounds.verdict, ruling: rounds.ruling,
    critical: rounds.critical, major: rounds.major, minor: rounds.minor, nit: rounds.nit, family: rounds.family, headCommit: rounds.headCommit,
    requestedAt: rounds.requestedAt, completedAt: rounds.completedAt,
    released: sql<boolean>`coalesce(${frozenReviewResults.filedAt} is not null and ${frozenReviewResults.verdict} = ${rounds.verdict}
      and instr(${rounds.findings}, ${RELEASED_REVIEW_STOP + '\n'}) = 1, 0)`.mapWith(Boolean),
    skipped: sql<boolean>`coalesce(${rounds.seat}=2 and ${jobs.exitBy}='loom' and instr(${jobs.endedNote}, ${NO_SECOND_FAMILY})=1, 0)`.mapWith(Boolean) }).from(rounds).leftJoin(jobs, eq(jobs.id, rounds.job))
    .leftJoin(frozenReviewResults, eq(frozenReviewResults.job, rounds.job))
    .where(eq(rounds.change, change)).orderBy(asc(rounds.step), asc(rounds.seat), asc(rounds.requestedAt)).all()
    .map(({ findings, ...row }) => { const cited = readCited(findings); return cited ? { ...row, cited } : row; });
  const rows = filing ? read.map(row => row.job === filing.job && row.completedAt === null ? { ...row, ...filing, completedAt: row.requestedAt } : row) : read;
  const steps = new Map<number, Round[]>();
  for (const row of rows) if (row.step !== null) steps.set(row.step, [...steps.get(row.step) ?? [], row]);
  const made = [...steps.entries()].map(([step, seats]): Step => {
    const pending = seats.some(seat => seat.completedAt === null);
    const kind = seats[0].kind;
    const gave = (seat: Round) => seat.completedAt !== null && seat.verdict !== 'NONE' && (kind !== 'referee' || !!seat.ruling);
    const counted = seats.filter(seat => !seat.skipped);
    const outcome: Step['outcome'] = pending ? null : kind === 'referee'
      ? (gave(seats[0]) ? seats[0].ruling : 'NONE')
      : !counted.length || counted.some(seat => seat.verdict === 'NONE') ? 'NONE' : counted.every(seat => seat.verdict === 'CLEAR') ? 'CLEAR' : 'BLOCKING';
    const most = (key: keyof Severity) => Math.max(0, ...seats.map(seat => seat[key] ?? 0));
    return { step, kind, ...(seats.some(seat => seat.released) ? {released: true} : {}), head: seats[0].headCommit, requestedAt: seats[0].requestedAt, pending, outcome,
      severity: { critical: most('critical'), major: most('major'), minor: most('minor'), nit: most('nit') },
      families: seats.flatMap(seat => seat.family && gave(seat) ? [seat.family] : []), ...citedOf(counted) };
  });
  const byStep = new Map(made.map(step => [step.step, step]));
  for (const reserved of reservedSteps(db, change)) {
    const known = byStep.get(reserved.step);
    if (known) { known.pending = true; known.outcome = null; continue; }
    byStep.set(reserved.step, { ...reserved, pending: true, outcome: null, severity: { critical: 0, major: 0, minor: 0, nit: 0 }, families: [] });
  }
  const ordered = [...byStep.values()].sort((a, b) => a.step - b.step);
  // Only the service can attach evidence to a request. A body copying its words cannot reset the budget.
  const cards = db.select({note: approvalRecord.note, details: approvals.details, moved: movedLoopCard(db).mapWith(Boolean)}).from(approvals)
    .innerJoin(approvalRecord, and(eq(approvalRecord.approval, approvals.id), eq(approvalRecord.event, 'request')))
    .where(and(eq(approvals.kind, 'merge'), cardsForChange(change))).all();
  const oversized = new Set<number>();
  const evidence = new Map<number, boolean>();
  for (const card of cards) {
    if (card.note === loopStopRecord && card.moved)
      oversized.add(Number(/Review loop step (\d+);/.exec(card.details)?.[1]) - 1);
    const step = /^Review loop evidence through step (\d+)$/.exec(card.note)?.[1];
    if (step) evidence.set(Number(step), card.moved || evidence.get(Number(step)) === true);
  }
  for (const [i, step] of ordered.entries()) {
    if (step.released || oversized.has(step.step) || evidence.get(step.step) && nextStep(ordered.slice(0, i + 1)).kind === 'approval') {
      step.released = true;
    }
  }
  return ordered;
}

/** A review step's citations, its seats' together: a seat with no CRITICAL or MAJOR finding cites nothing, and one with
 * some but no line (filed before the measure) leaves the step's unknown. */
function citedOf(seats: readonly Round[]): { cited?: string[][] } {
  const lists: string[][] = [];
  for (const seat of seats) {
    if (seat.completedAt === null || seat.verdict === 'NONE') continue;
    if (seat.cited) lists.push(...seat.cited);
    else if ((seat.critical ?? 0) + (seat.major ?? 0) > 0) return {};
  }
  return { cited: lists };
}

const cardsForChange = (change: string) => sql`substr(${approvals.target}, 1, instr(${approvals.target}, '@') - 1) = ${change}`;

/** What the loop asks for next, decided from its steps alone:
 * - `pending`: a step has not ended yet; nothing more is asked until it has.
 * - `review`: an ordinary round. After a referee's FIX, it is the one round on the MUST-FIX list.
 * - `referee` (t-2483; `trend`): from round 2, at once when a round churns (its CRITICAL and MAJOR findings are mostly
 *   in files no earlier round's findings cited, and their count did not drop); from round REFEREE_AFTER_ROUND, at the
 *   first round that does not converge (its count dropped, or most of its findings are in files the round before it
 *   cited: the same problems, whittled down); after REVIEW_ROUNDS_MAX review rounds whatever they did; and at once when
 *   the round after a referee's FIX is not CLEAR.
 * - `done`: the latest step was CLEAR or a referee's SHIP, at `head`. This alone lets a merge go ahead (loopMergeAllowance).
 * - `approval`: a second referee FIX, or rounds that gave no verdict NONE_IN_A_ROW times in a row or NONE_IN_ALL times
 *   in all, or ORDINARY_ROUNDS_MAX review rounds since the last CLEAR or SHIP without finishing. Never another round: an owner decides.
 * A step that gave no verdict (a failed job, an answer with no verdict line) is no round for convergence and no review
 * by its family; it is asked again (`retry`), but it counts toward the bound, so a reviewer that always fails cannot
 * start jobs without end. */
export type Next = { kind: 'pending' } | { kind: 'review'; mustFix: boolean; retry: boolean } | { kind: 'referee'; why: string; retry: boolean }
  | { kind: 'done'; outcome: 'CLEAR' | 'SHIP'; head: string } | { kind: 'approval'; why: string };
export const REFEREE_AFTER_ROUND = 3;
/** The most review rounds of one stretch before a referee, however they converge. */
export const REVIEW_ROUNDS_MAX = 6;
export const NONE_IN_A_ROW = 2;
export const NONE_IN_ALL = 3;
/** The bound on all review steps of a stretch, those that gave no verdict included, past any run the rules above reach:
 * REVIEW_ROUNDS_MAX rounds, the round on a referee's MUST-FIX list and the NONE_IN_ALL - 1 failed rounds a change may
 * have are nine, and the second referee after them is still called. A safety net, never the loop's ordinary end. */
export const ORDINARY_ROUNDS_MAX = REVIEW_ROUNDS_MAX + 1 + NONE_IN_ALL;
export function nextStep(steps: readonly Step[]): Next {
  if (steps.some(step => step.pending)) return { kind: 'pending' };
  const last = steps.at(-1);
  // A moved stop authorizes one ordinary review of the replacement head. It spends no new referee or retry budget.
  if (last?.released) return { kind: 'review', mustFix: false, retry: false };
  if (steps.at(-2)?.released && (last?.outcome === 'CLEAR' || last?.outcome === 'SHIP'))
    return { kind: 'done', outcome: last.outcome, head: last.head };
  const current = stretch(steps);
  const stop = current.find(step => step.released);
  if (stop) return { kind: 'approval', why: `Step ${stop.step} required an owner decision. The review of the replacement head ${last?.outcome === 'NONE' ? 'gave no verdict' : 'did not clear it'}.` };
  const none = steps.filter(step => step.outcome === 'NONE').length;
  let row = 0;
  for (let i = steps.length - 1; i >= 0 && steps[i].outcome === 'NONE'; i--) row++;
  if (row >= NONE_IN_A_ROW) return { kind: 'approval', why: `${row} rounds in a row gave no verdict.` };
  if (none >= NONE_IN_ALL) return { kind: 'approval', why: `${none} rounds of this change gave no verdict.` };
  const reviews = current.filter(step => step.kind === 'review').length;
  // A push does not reset the budget: only a CLEAR or a referee's SHIP starts a new run of ordinary rounds.
  if (reviews >= ORDINARY_ROUNDS_MAX)
    return { kind: 'approval', why: `${reviews} review rounds since the last CLEAR or SHIP ended without completing the review.` };
  const base = counted(steps.filter(step => step.outcome !== 'NONE'));
  if (!row) return base;
  // The latest step gave no verdict: it is asked again, whatever the step before it ended as.
  return base.kind === 'referee' ? { ...base, retry: true } : base.kind === 'approval' ? base : { kind: 'review', mustFix: base.kind === 'review' && base.mustFix, retry: true };
}
/** The steps since the last CLEAR or referee SHIP: one stretch of the loop. A CLEAR or SHIP that a later push and round
 * left behind (CI failed after it, say) ended the stretch before it, so the rounds after it are counted afresh: for the
 * referee after round 3, for the ordinary-round bound and for the second FIX, which is an owner's approval only within
 * one stretch. */
export function stretch<T extends Pick<Step, 'outcome'>>(steps: readonly T[]): T[] {
  let end = -1;
  steps.forEach((step, index) => { if (step.outcome === 'CLEAR' || step.outcome === 'SHIP') end = index; });
  return steps.slice(end + 1);
}
function counted(all: readonly Step[]): Next {
  const last = all.at(-1);
  if (!last) return { kind: 'review', mustFix: false, retry: false };
  if (last.outcome === 'CLEAR' || last.outcome === 'SHIP') return { kind: 'done', outcome: last.outcome, head: last.head };
  const steps = stretch(all);
  const referees = steps.filter(step => step.kind === 'referee');
  if (last.kind === 'referee')
    return referees.length >= 2 ? { kind: 'approval', why: 'A second referee ruled FIX.' } : { kind: 'review', mustFix: true, retry: false };
  if (referees.length) return { kind: 'referee', why: 'The round on the referee\'s MUST-FIX list was not CLEAR.', retry: false };
  const reviews = steps.filter(step => step.kind === 'review'), n = reviews.length;
  if (n >= REVIEW_ROUNDS_MAX) return { kind: 'referee', why: `Round ${n} ended without CLEAR, and ${REVIEW_ROUNDS_MAX} review rounds are the most loom runs before a referee.`, retry: false };
  const previous = reviews.at(-2);
  if (!previous) return { kind: 'review', mustFix: false, retry: false };
  const went = `CRITICAL+MAJOR went from ${previous.severity.critical + previous.severity.major} to ${last.severity.critical + last.severity.major}`;
  const how = trend(reviews.slice(0, -1), last);
  if (how === 'churn')
    return { kind: 'referee', retry: false, why: `Round ${n} churned: ${went}, and most of its CRITICAL and MAJOR findings are in files no earlier round's findings cited. A reviewer finding different problems each round is churn, not convergence.` };
  if (how === 'dropping' || how === 'whittling' || n < REFEREE_AFTER_ROUND) return { kind: 'review', mustFix: false, retry: false };
  return { kind: 'referee', retry: false, why: `Round ${n} did not converge: ${went}` + (last.severity.critical > previous.severity.critical ? ', with a new CRITICAL' : '') +
    ', and its findings are not mostly in the files the round before it cited.' };
}

/** How a review round moved from the rounds before it in its stretch (`earlier`, oldest first), by Jonathan's ruling
 * (2026-11-30, t-2483): rounds that keep finding the same problems and whittle them down are the loop working; rounds
 * that each find completely different problems are a reviewer primed to always find something.
 * - `dropping`: CRITICAL+MAJOR is lower than the round before's, whatever its CRITICAL count did: fewer blocking
 *   findings is the loop working, even when one of them is newly CRITICAL.
 * - `whittling`: not dropping, but at least half of its CRITICAL and MAJOR findings cite a file that the round before's
 *   findings cited (CITED_FILES).
 * - `churn`: not dropping, and more than half of them cite files only, none of which any earlier round's findings cited.
 * - `stalled`: none of these, or loom cannot tell (a round filed before the measure, or no CRITICAL or MAJOR finding). */
export type Trend = 'dropping' | 'whittling' | 'churn' | 'stalled';
export function trend(earlier: readonly Pick<Step, 'severity' | 'cited'>[], current: Pick<Step, 'severity' | 'cited'>): Trend {
  const previous = earlier.at(-1);
  if (!previous) return 'stalled';
  const total = (severity: Severity) => severity.critical + severity.major;
  if (total(current.severity) < total(previous.severity)) return 'dropping';
  const found = current.cited;
  if (!found?.length || !previous.cited) return 'stalled';
  const before = new Set(previous.cited.flat());
  if (found.filter(files => files.some(file => before.has(file))).length * 2 >= found.length) return 'whittling';
  if (earlier.some(step => !step.cited)) return 'stalled';
  const ever = new Set(earlier.flatMap(step => step.cited!.flat()));
  return found.filter(files => files.length && files.every(file => !ever.has(file))).length * 2 > found.length ? 'churn' : 'stalled';
}

/** The order a family is tried in for one seat of a change, from its steps: families that have not reviewed this change
 * yet, then those that have, the least recent first, and the author's own family last. A family whose round gave no
 * verdict has not reviewed it (Step.families). Placement takes the first family that could run it at all, and waits for
 * one that is only busy (runtime/review-families.ts). */
function familyOrder(author: string | null, steps: readonly Step[]): string[] {
  const last = new Map<string, string>();
  for (const step of steps) for (const family of step.families) if ((last.get(family) ?? '') < step.requestedAt) last.set(family, step.requestedAt);
  const fresh = FAMILIES.filter(family => family !== author && !last.has(family));
  const reviewed = [...last.entries()].filter(([family]) => family !== author).sort(([, a], [, b]) => a.localeCompare(b)).map(([family]) => family);
  return [...new Set([...fresh, ...reviewed, ...(author ? [author] : [])])];
}
/** The family order a referee is placed by (familyOrder): a referee of the author's family is the last resort. */
export function refereeFamilies(author: string | null, steps: readonly Step[]): string[] {
  return familyOrder(author, steps);
}
/** The family order a review round's one seat is placed by (familyOrder; t-2483): never the author's family while another
 * can take it, a family that has not reviewed this change before one that has (so a third family, once signed in, gets
 * the next round), and the author's own only when no other family can run it at all, rather than waiting for one. */
export function reviewFamilies(author: string | null, steps: readonly Step[] = []): string[] {
  return familyOrder(author, steps);
}
/** The order for a high tier's second seat, once its first seat's job is formed and placed: a family that is neither the
 * author's nor the first seat's, else a fresh body of the author's family (when only two families are signed in). Never
 * the first seat's family: the dispatcher also keeps it out of the fallback (runtime/review-families.ts, `never`). */
export function secondSeatFamilies(author: string | null, first: string | null): string[] {
  return [...new Set([...FAMILIES.filter(family => family !== author && family !== first), ...(author && author !== first ? [author] : [])])];
}

/** A file of a change that is (or may be) a schema migration: a migrations directory, a pinned shape, SQL, or loom's
 * own schema and upgrade steps. */
export function migrationPath(path: string): boolean {
  return /(^|\/)(migrations?|shipped-shapes)\//i.test(path) || /\.sql$/i.test(path) || path === 'src/core/data/database.ts' || path === 'src/core/data/schema.ts';
}
/** The most files GitHub lists for a change (pieces/changes/github.ts): a change with that many may have more. */
const FILES_LISTED = 100;
/** Whether a change carries a schema migration, as far as loom can tell from the files it read. A change whose files loom
 * has not read, or whose list may be cut, is taken to carry one: the cost of asking is a question, of not asking a
 * one-way door. */
export function carriesMigration(db: DataDatabase, change: string): boolean {
  const files = db.select({ path: changeFiles.path }).from(changeFiles).where(eq(changeFiles.change, change)).all();
  return !files.length || files.length >= FILES_LISTED || files.some(file => migrationPath(file.path));
}

/** What the loop allows for merging `change` at `head`, in this order, the first that holds deciding:
 * 1. The change is not open, or `head` is not its head: no.
 * 2. The loop is an owner's approval (nextStep, `approval`): no, at every head, an older CLEAR head included. Only the
 *    owner's answer to the approval decides.
 * 3. The loop's latest step is not a CLEAR or a referee SHIP at `head` (nextStep, `done`): no. A newer round still
 *    running, one that gave no verdict, or a BLOCKING after the CLEAR all leave it undecided; an earlier CLEAR is never
 *    enough.
 * 4. The change carries a schema migration (or loom cannot tell that it does not): no, it is an approval for an owner.
 * 5. CI is not green on `head`: not yet.
 * 6. Otherwise: yes. */
export type MergeAllowance = { may: true; outcome: 'CLEAR' | 'SHIP' } | { may: false; reason: string; approval?: true };
export const MIGRATION_ASKS = 'The change carries a schema migration, so it is an approval for an owner, not a merge with nobody looking.';
/** The migration is asked of an owner whatever CI says: the owner's card says CI's state, and the merge itself still
 * waits for green. */
/** A payload overflow ends review admission durably in the owner's card, across subsequent pushes. */
export const LOOP_STOPPED = 'Review loop stopped: ';
/** The loop is stopped only by its own stop card: one whose request event carries the service's marker (loopStopCard),
 * never by a card whose `why` merely starts with LOOP_STOPPED, which any request may write. The earliest such card for
 * the change decides, so the reason is the same on every read. */
export function stoppedLoop(db: DataDatabase, change: string): string | undefined {
  return db.select({why: approvals.why}).from(approvals)
    .where(and(eq(approvals.kind, 'merge'), cardsForChange(change), sql`not ${movedLoopCard(db)}`,
      loopStopCard(db, approvals.id)))
    .orderBy(asc(approvals.askedAt), asc(approvals.id)).get()?.why;
}
export function loopMergeAllowance(db: DataDatabase, change: string, head: string, steps: readonly Step[] = loopSteps(db, change), mergedEvidence = false): MergeAllowance {
  const row = db.select().from(changes).where(eq(changes.id, change)).get();
  if (!row || !(row.state === 'open' || mergedEvidence && row.state === 'merged')) return { may: false, reason: 'The pull request is not open.' };
  if (row.headCommit !== head) return { may: false, reason: 'That commit is not the pull request\'s head.' };
  // A draft is its author's word that it is not ready, whatever its head and CI say: a CLEAR before it went back to draft
  // does not merge it. Marking it ready moves no head, so the loop's answer for the head stands once it is.
  if (row.draft) return { may: false, reason: 'The pull request is a draft: mark it ready for review before merging.' };
  if (lastChangeAnswer(db,change)?.event==='deny') return {may:false,approval:true,reason:'An owner denied this pull request. Only a later explicit owner allow lifts that denial.'};
  const stopped = stoppedLoop(db,change);
  if(stopped)return {may:false,approval:true,reason:stopped};
  const next = nextStep(steps);
  if (next.kind === 'approval') return { may: false, approval: true, reason: `The review loop is an approval for an owner: ${next.why}` };
  if (next.kind === 'pending') return { may: false, reason: 'A round of this pull request\'s review is still running: the latest round decides.' };
  if (next.kind !== 'done' || next.head !== head) return { may: false, reason: 'The latest round of this pull request is not a CLEAR or a referee SHIP on this commit.' };
  if (carriesMigration(db, change)) return { may: false, approval: true, reason: MIGRATION_ASKS };
  if (row.checks !== 'passing') return { may: false, reason: 'CI is not green on this commit yet: merge once it is.' };
  return { may: true, outcome: next.outcome };
}
/** Only the parent's turn holding the actual end-of-build wake can continue the build's merge.
 * An unrelated turn in the same owner's thread gets no allowance. */
export function heldBuild(db: DataDatabase, parent: string, job: string, change: string, head: string, mergedEvidence = false) {
  const rows = db.select({marker:messages}).from(inbox).innerJoin(messages,eq(messages.inboxItem,inbox.id))
    .where(and(eq(inbox.job,job),eq(inbox.conversation,parent),eq(inbox.source,'handoff'),eq(messages.kind,'notice'))).all();
  for (const {marker} of rows) {
    const facts=wakeFacts(marker);
    if (facts?.event!=='ended'||!facts.session||!facts.word||!facts.mergeTargets?.includes(mergeTargetFor(change,head))) continue;
    const child=db.select().from(conversations).where(eq(conversations.id,facts.session)).get();
    if (child && ownChange(db,child,change,mergedEvidence) && reviewThread(db,child)?.conversation===parent &&
      sessionPulls(db,child,head).some(pull=>pull.id===change)) return child;
  }
}
/** What approvals.rule answers every agent caller for merging a pull request (shared-work-body.ts). The loop has no
 * say on a change with no step: the household's standing rules answer as before. Once it has one, the loop's answer is
 * final for every caller: `do` for the change's own build session or the parent turn holding its end wake, when loopMergeAllowance allows it and its job was woken on
 * an owner's word (`ownerWoken`, the same test an owner's thread is held to); otherwise `ask`, and no standing rule is
 * read after it, so a standing `do` never overrides an approval the loop requires, a newer round, or a FIX. */
export function loopMergeRule(db: DataDatabase, cv: Pick<typeof conversations.$inferSelect, 'id' | 'agent' | 'venue' | 'place' | 'member'> | undefined, change: string, head: string, ownerWoken: boolean, job?: string):
  { tier: 'do' | 'ask'; reason?: string } | undefined {
  const steps = loopSteps(db, change);
  if (!steps.length) return;
  if (!cv || !(ownChange(db, cv, change) || cv.venue==='loom' && job && heldBuild(db,cv.id,job,change,head)))
    return { tier: 'ask', reason: "A loop merge requires the pull request’s build session or the parent turn holding its end wake for this head." };
  const allowed = loopMergeAllowance(db, change, head, steps);
  if (!allowed.may) return { tier: 'ask', reason: allowed.reason };
  return ownerWoken ? { tier: 'do' } : { tier: 'ask', reason: 'This job was not woken on an owner\'s word.' };
}

/** A build session: a private handed-off conversation in the build work role (not itself a review). */
export function buildSession(cv: Pick<typeof conversations.$inferSelect, 'venue' | 'place' | 'member'>): boolean {
  const request = reviewRequest(cv);
  return !!request && !request.target && request.role?.id === BUILD_ROLE && cv.member !== null;
}
/** The conversation that asked for the round of a review job: its child's parent job's conversation. */
export function askedFrom(db: DataDatabase, reviewJob: string): string | undefined {
  const child = db.select({ venue: conversations.venue, place: conversations.place }).from(jobs)
    .innerJoin(conversations, eq(conversations.id, jobs.conversation)).where(eq(jobs.id, reviewJob)).get();
  const parent = child && reviewRequest(child)?.parent;
  return parent ? db.select({ conversation: jobs.conversation }).from(jobs).where(eq(jobs.id, parent)).get()?.conversation ?? undefined : undefined;
}
/** Whether `change` is the build session `cv`'s own pull request: a change loom attributes to the session's agent, open,
 * and citing a ticket the session was handed off for. Loom does not see who pushed a branch, so this is what it can
 * hold: another agent's change, or one for other tickets, is never a session's own. Two build sessions of one agent on
 * one ticket may both drive its loop (a session that died is continued by another); its steps are the change's, so a
 * new session does not start the count again, and no two rounds run at once (`pending`). */
export function ownChange(db: DataDatabase, cv: Pick<typeof conversations.$inferSelect, 'id' | 'agent' | 'venue' | 'place' | 'member'>, change: string, mergedEvidence = false): boolean {
  if (!buildSession(cv)) return false;
  const row = db.select({ agent: changes.agent, state: changes.state }).from(changes).where(eq(changes.id, change)).get();
  if (!row || row.agent !== cv.agent || !(row.state === 'open' || mergedEvidence && row.state === 'merged')) return false;
  const tickets = db.select({ task: conversationTasks.task }).from(conversationTasks).where(eq(conversationTasks.conversation, cv.id)).all().map(row => row.task);
  return !!tickets.length && !!db.select({ task: changeTasks.task }).from(changeTasks).where(and(eq(changeTasks.change, change), inArray(changeTasks.task, tickets))).limit(1).get();
}

/** The author of a change as a review request records it (ReviewLoop.author): the harness, model and family of the job
 * that wrote it, when loom knows that job; otherwise no harness, no model (`''`) and the family the evidence names, or
 * none (null) when nothing does. */
export interface Author { harness: string | null; model: string; family: string | null }
type Asker = { job: Pick<typeof jobs.$inferSelect, 'harness' | 'model'>; cv: Pick<typeof conversations.$inferSelect, 'id' | 'agent' | 'venue' | 'place' | 'member'> };
/** The author of `change` by the build session that owns it: the asking job's own when a build session asks of its own
 * change; for any other asker (an owner's thread relaying a round), the latest job of the build session that owns the
 * change, when loom finds one. Undefined when no session owns it. */
export function sessionAuthor(db: DataDatabase, change: string, asker: Asker): Author | undefined {
  const of = (job: Pick<typeof jobs.$inferSelect, 'harness' | 'model'>) => ({ harness: job.harness ?? null, model: job.model, family: familyOf(job.harness) });
  if (buildSession(asker.cv)) return of(asker.job);
  const sessions = db.select({ cv: conversations }).from(conversations).where(and(eq(conversations.agent, asker.cv.agent), eq(conversations.venue, 'handoff'))).all()
    .map(row => row.cv).filter(cv => ownChange(db, cv, change)).sort((a, b) => b.startedAt.localeCompare(a.startedAt) || b.id.localeCompare(a.id));
  for (const cv of sessions) {
    const job = db.select({ harness: jobs.harness, model: jobs.model, queuedAt: jobs.queuedAt }).from(jobs).where(eq(jobs.conversation, cv.id)).all()
      .filter(job => job.harness).sort((a, b) => b.queuedAt.localeCompare(a.queuedAt))[0];
    if (job) return of(job);
  }
}
/** The author of `change`, for a request from `asker`'s job, from evidence of who wrote it, the first that holds deciding
 * (t-2501):
 * 1. The build session that owns the change (sessionAuthor).
 * 2. The change's commits (`commits`, their messages oldest first, as the forge gave them): the family the most recent
 *    one's `Co-Authored-By` trailers name (commitFamily).
 * 3. The family the asker states (`stated`, conversation.review's `authorFamily`).
 * 4. Otherwise none (null): not known. Never the asker's own family, which is only who asked: an owner's thread running
 *    on Codex relays a round of a change Claude wrote (#2428, #2430). */
export function authorOf(db: DataDatabase, change: string, asker: Asker, evidence: { commits?: readonly string[]; stated?: string } = {}): Author {
  return sessionAuthor(db, change, asker)
    ?? { harness: null, model: '', family: (evidence.commits && commitFamily(evidence.commits)) || evidence.stated || null };
}

/** One finding loom holds for a referee: its number in the list loom gives (F1, F2, …), the step and family whose answer
 * it came from, and the line as the reviewer wrote it. */
/** A held finding. `blocking`: its severity word is CRITICAL or MAJOR (findingLines), so a referee's file gives it room
 * before any MINOR or NIT (review-brief.ts, refereeFindings). */
export interface HeldFinding { n: number; step: number; family: string | null; line: string; blocking?: boolean }
/** Why a round's findings are not in the list: they outlived the household's keep time for words. */
export const FINDINGS_EXPIRED = (step: number) => `Loom no longer holds the findings of step ${step}: they outlived the household's keep time for words.`;
/** The findings loom gives a referee (docs/runtime/worker.md, "The review loop"): every finding line (findingLines) of the
 * answers of this change's review rounds since its last CLEAR or SHIP (`stretch`), in step and seat order, kept sealed on each round when it
 * was filed (`openFindings`). Loom holds them, not the session: a session that asks a referee may add a note to any of
 * them, never leave one out. `filing`: the round being filed now, whose lines are not stored yet. */
export async function heldFindings(db: DataDatabase, key: WordsKey, change: string, now: string, steps: readonly Step[] = loopSteps(db, change),
  filing?: { job: string; family: string | null; lines: readonly string[] }): Promise<{ findings: HeldFinding[]; expired: string[] }> {
  const clear = Math.max(0, ...steps.filter(step => step.outcome === 'CLEAR' || step.outcome === 'SHIP').map(step => step.step));
  const rows = db.select({ job: rounds.job, step: rounds.step, family: rounds.family, verdict: rounds.verdict, completedAt: rounds.completedAt, openFindings: rounds.openFindings })
    .from(rounds).where(and(eq(rounds.change, change), eq(rounds.kind, 'review'))).orderBy(asc(rounds.step), asc(rounds.seat), asc(rounds.requestedAt)).all();
  const findings: HeldFinding[] = [], expired: string[] = [];
  for (const row of rows) {
    if (row.step === null || row.step <= clear) continue;
    let lines: readonly string[] = [];
    let family = row.family;
    if (filing && row.job === filing.job) { lines = filing.lines; family = filing.family; }
    else if (row.completedAt === null || row.verdict === 'NONE' || !row.openFindings) continue;
    else {
      const sealed = handoffEnvelope(row.openFindings);
      if (!sealed || Date.parse(sealed.keepUntil) <= Date.parse(now)) { if (!expired.includes(FINDINGS_EXPIRED(row.step))) expired.push(FINDINGS_EXPIRED(row.step)); continue; }
      const parsed: unknown = JSON.parse(await key.open(Buffer.from(sealed.cipher, 'base64')));
      lines = Array.isArray(parsed) ? parsed.filter((line): line is string => typeof line === 'string') : [];
    }
    for (const line of lines) {
      const severity = findingLines(line)[0]?.severity;
      findings.push({ n: findings.length + 1, step: row.step, family, line, ...(severity === 'critical' || severity === 'major' ? { blocking: true } : {}) });
    }
  }
  return { findings, expired };
}
/** What a session's mail says of the referee's file: every finding, up to the file's bound, and what happens past it. */
export const REFEREE_FILE_TOLD = `The referee is given every one of these in its findings file, up to ${REFEREE_FINDINGS_BYTES / 1024} KiB. Past that, CRITICAL and MAJOR findings get the room first, the file names those left out, and a SHIP from a file that left out a CRITICAL or MAJOR finding is filed as FIX.`;
/** The most of the held findings a session's mail lists; the referee's file holds them up to its bound (REFEREE_FILE_TOLD). */
export const FINDINGS_LISTED_MAX = 6000;
/** How a session is shown the findings loom will give the referee, numbered, so a note can name the one it is about. */
export function listedFindings(held: { findings: readonly HeldFinding[]; expired: readonly string[] }): string {
  const lines: string[] = [];
  let size = 0, shown = 0;
  for (const finding of held.findings) {
    const line = `F${finding.n} (step ${finding.step}${finding.family ? ', ' + finding.family : ''}): ${finding.line}`;
    if (size + line.length > FINDINGS_LISTED_MAX) break;
    lines.push(line); size += line.length + 1; shown++;
  }
  if (shown < held.findings.length) lines.push(`… and ${held.findings.length - shown} more, F${shown + 1} to F${held.findings.length}.`);
  // The referee's file holds every one up to its bound (review-brief.ts, REFEREE_FINDINGS_BYTES); the mail says so plainly.
  if (held.findings.length) lines.push(REFEREE_FILE_TOLD);
  return [...lines, ...held.expired].join('\n');
}
