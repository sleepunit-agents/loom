/** Review findings that do not block become tickets (t-2505). The reviewer is QA: what it finds is not dropped when it
 * does not stop the merge. When a pull request's review round is filed CLEAR, loom files one ticket per MINOR or NIT
 * finding of that round; when a referee rules SHIP, one per finding it ruled POLISH, and per MINOR or NIT finding it did
 * not rule WRONG. Loom files them itself, from the finding lines it already parsed (review-loop.ts, findingLines and
 * heldFindings): a reviewer runs read-only and holds no credential.
 *
 * Each is a bug, P3, in the change's project, under the first ticket the review was asked for (or one the change is
 * linked to), created by the agent that reviewed and owned by the agent whose change it is. A finding is filed once a
 * change: the ticket's source is `review-finding` and a key of the change and the finding's words with their line
 * numbers left out (`findingKey`), so a reviewer repeating itself in a later round, at moved lines, files nothing new.
 * Filing never holds up the round: a ticket that cannot be made is counted, said in the round's words, and the round is
 * filed all the same. */
import { createHash } from 'node:crypto';
import { and, eq, inArray } from 'drizzle-orm';
import type { DataDatabase } from '../data/database.js';
import { changes, changeTasks, conversationTasks, tasks } from '../data/schema.js';
import { taskService } from '../../apps/tasks.js';

/** The source a finding's ticket carries, with `findingKey` as its id. */
export const FINDING_TICKET_SOURCE = 'review-finding';
/** The longest title a finding's ticket is given (the task tools' own bound is 300). */
export const FINDING_TITLE_MAX = 120;

export interface FindingToFile {
  /** The finding line as the reviewer wrote it (its whole line when loom cut it). */
  line: string;
  severity: 'critical' | 'major' | 'minor' | 'nit';
  /** The loop step it was found in, and by whom. */
  step: number | null;
  family: string | null;
  model?: string | null;
  /** A referee ruled it POLISH. */
  polish?: boolean;
}

const SEVERITY_WORD = /^(?:critical|major|minor|nit)\b/i;
/** A cited path with its line or range, as a finding starts with it after its severity (`src/x.ts:93`, `src/x.ts:93-120`). */
const CITE = /^`?[\w.@/[\]+-]+:\d+(?:-\d+)?`?/u;

/** A finding's leading citation, its path without the line (or nothing), and its words after it, without its marks and
 * severity. */
function parts(line: string): { path: string; words: string } {
  let text = line.trim().replace(/^(?:[-*+]\s+|\d+[.)]\s*|#{1,6}\s+|[\s*_`[(])+/u, '');
  text = text.replace(SEVERITY_WORD, '').replace(/^[*_`\])\s:–—-]+/u, '');
  const cite = CITE.exec(text)?.[0] ?? '';
  return { path: cite.replace(/`/g, '').replace(/:\d+(?:-\d+)?$/, ''), words: text.slice(cite.length).replace(/^[\s,:;–—-]+/u, '').trim() };
}
const body = (line: string) => parts(line).words;

/** Whether the reviewer said the change introduced it, or that it was there before. */
export function findingOrigin(line: string): 'introduced' | 'pre-existing' | 'unsaid' {
  return /\bpre-?existing\b/i.test(line) ? 'pre-existing' : /\bintroduced\b/i.test(line) ? 'introduced' : 'unsaid';
}

/** A ticket's title from a finding: its words after the severity, the citation and the origin label, cut at a word. */
export function findingTitle(line: string): string {
  let text = body(line).replace(/^(?:introduced|pre-?existing)\b[^.]*\.\s*/i, '').replace(/\s+/g, ' ').trim();
  if (!text) text = body(line).replace(/\s+/g, ' ').trim() || 'Review finding';
  if (text.length <= FINDING_TITLE_MAX) return text;
  const cut = text.slice(0, FINDING_TITLE_MAX - 1), space = cut.lastIndexOf(' ');
  return (space > FINDING_TITLE_MAX / 2 ? cut.slice(0, space) : cut).replace(/[\s,;:.–—-]+$/u, '') + '…';
}

/** One finding of one change, whatever round said it and at whatever lines: the change, the file it cites, and its words
 * in lower case with line numbers, marks and the severity word left out. */
export function findingKey(change: string, line: string): string {
  const { path, words } = parts(line);
  const said = words.toLowerCase().replace(/:\d+(?:-\d+)?\b/g, '').replace(/[^\p{L}\p{N}/._-]+/gu, ' ').replace(/\s+/g, ' ').trim();
  return `${change}:${createHash('sha256').update(path + '\n' + said).digest('hex').slice(0, 24)}`;
}

/** The finding numbers a referee ruled each way (`F2: POLISH`, `F3 to F9, F12: POLISH`), from its ruling lines. */
export function refereeRulings(lines: readonly string[]): Map<number, 'MUST-FIX' | 'POLISH' | 'WRONG'> {
  const ruled = new Map<number, 'MUST-FIX' | 'POLISH' | 'WRONG'>();
  for (const line of lines) {
    const ruling = /\b(MUST-FIX|POLISH|WRONG)\b/.exec(line)?.[1] as 'MUST-FIX' | 'POLISH' | 'WRONG' | undefined;
    if (!ruling) continue;
    const head = line.slice(0, line.indexOf(ruling));
    for (const run of head.matchAll(/F(\d+)\*{0,2}(?:\s*(?:to|-|–|—)\s*\*{0,2}F(\d+))?/g)) {
      const from = Number(run[1]), to = run[2] ? Number(run[2]) : from;
      for (let n = from; n <= to && n - from < 1000; n++) if (!ruled.has(n)) ruled.set(n, ruling);
    }
  }
  return ruled;
}

export interface FindingTickets { filed: string[]; known: string[]; failed: number }

/** Files a ticket for each finding not filed for this change before. Never throws: what fails is counted. */
export function fileFindingTickets(db: DataDatabase, now: () => string, input: {
  change: string; head: string; reviewer: string; owner: string; conversation: string; findings: readonly FindingToFile[];
}): FindingTickets {
  const result: FindingTickets = { filed: [], known: [], failed: 0 };
  if (!input.findings.length) return result;
  let change: { repository: string; number: number; project: string | null } | undefined, parent: string | undefined;
  try {
    change = db.select({ repository: changes.repository, number: changes.number, project: changes.project }).from(changes).where(eq(changes.id, input.change)).get();
    // Under the first ticket the review was asked for, else one the change is linked to.
    const asked = db.select({ task: conversationTasks.task }).from(conversationTasks).where(eq(conversationTasks.conversation, input.conversation)).all().map(row => row.task);
    const linked = db.select({ task: changeTasks.task }).from(changeTasks).where(eq(changeTasks.change, input.change)).all().map(row => row.task);
    const candidates = [...asked, ...linked];
    const known = candidates.length ? new Set(db.select({ id: tasks.id }).from(tasks).where(inArray(tasks.id, candidates)).all().map(row => row.id)) : new Set<string>();
    parent = candidates.find(id => known.has(id));
  } catch { return { ...result, failed: input.findings.length }; }
  if (!change) return { ...result, failed: input.findings.length };
  const service = taskService(db, now), pull = `${change.repository}#${change.number}`;
  const seen = new Set<string>();
  for (const finding of input.findings) {
    const key = findingKey(input.change, finding.line);
    if (seen.has(key)) continue;
    seen.add(key);
    try {
      const before = db.select({ id: tasks.id }).from(tasks).where(and(eq(tasks.sourceKind, FINDING_TICKET_SOURCE), eq(tasks.sourceId, key))).get();
      if (before) { result.known.push(before.id); continue; }
      const origin = findingOrigin(finding.line), title = findingTitle(finding.line), severity = finding.severity.toUpperCase();
      const who = [finding.family && `${finding.family} reviewer`, finding.model].filter(Boolean).join(', ') || 'the reviewer';
      const made = service.create({
        title, type: 'bug', priority: 3, project: change.project,
        goal: `Fix what the review of ${pull} found: ${title}`,
        why: `${finding.polish ? 'A referee ruled it POLISH' : `Rated ${severity}`} in the review of ${pull}: true, but not a reason to stop the merge, so loom filed it as its own ticket (the reviewer is QA; 2026-12-01).`,
        description: [
          'The review finding, as the reviewer wrote it:', '', ...finding.line.split('\n').map(l => '> ' + l), '',
          `- Pull request: ${pull} (${input.change})`,
          `- Reviewed head: ${input.head}`,
          `- Round: ${finding.step !== null ? `step ${finding.step}` : 'unknown'}, by ${who}`,
          `- Rated: ${severity}${finding.polish ? ', ruled POLISH by a referee' : ''}; ${origin === 'unsaid' ? 'the reviewer did not say whether this change introduced it' : origin === 'introduced' ? 'introduced by this change' : 'already there before this change'}`,
        ].join('\n'),
        owner: { kind: 'agent', id: input.owner },
        source: { kind: FINDING_TICKET_SOURCE, id: key },
        ...(parent ? { parent } : {}),
      }, { kind: 'agent', id: input.reviewer });
      result.filed.push(made.id);
    } catch { result.failed++; }
  }
  return result;
}

/** What the round's words say of the tickets: which were filed, which already were, and what could not be. */
export function findingTicketsWords(tickets: FindingTickets): string {
  const parts: string[] = [];
  if (tickets.filed.length) parts.push(`Loom filed ${tickets.filed.length === 1 ? 'a ticket' : 'tickets'} for the findings that do not block: ${tickets.filed.join(', ')}.`);
  if (tickets.known.length) parts.push(`Already filed for this change: ${tickets.known.join(', ')}.`);
  if (tickets.failed) parts.push(tickets.failed === 1 ? 'Loom could not file a ticket for one finding that does not block; file it by hand.'
    : `Loom could not file tickets for ${tickets.failed} findings that do not block; file them by hand.`);
  return parts.join(' ');
}
