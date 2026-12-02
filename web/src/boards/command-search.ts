/** What the command menu (./command-menu.tsx) finds beyond what it holds: tickets (epics among them), projects and
 * knowledge pages, each asked of loom by the read its own brick already makes (knowledge by names only), once the member has stopped typing for
 * a moment, and only in the first step. The words typed go to loom as a LIKE pattern (tickets, projects) or as the
 * knowledge search's query; loom answers only with what the member may read. Nothing is kept: a new opening asks
 * again. */
import { useEffect, useMemo, useState } from 'react';
import { useDataQuery } from '../data/graphql';
import { memoryQueries } from '../memory/queries';
import { contacts, type Person } from '../pieces/people/model';

/** How long the member's typing must rest before the menu asks loom. */
export const QUIET_MS = 220;
/** At most this many of each kind are asked for and stand in the menu. */
export const FOUND = 6;

/** What was typed, once it has stopped changing for `ms`; empty at once when the box is cleared. */
export function useQuiet(typed: string, ms = QUIET_MS): string {
  const words = typed.trim(), [quiet, setQuiet] = useState('');
  useEffect(() => {
    if (!words) { setQuiet(''); return; }
    const timer = setTimeout(() => setQuiet(words), ms);
    return () => clearTimeout(timer);
  }, [words, ms]);
  return words ? quiet : '';
}

/** The words searched for, as one LIKE pattern: each word in turn, anything between (as the tickets brick does). */
export const likePattern = (typed: string) => `%${typed.trim().split(/\s+/).filter(Boolean).join('%')}%`;

export const ticketSearchQuery = `query MenuTickets($where:TasksFilters!){rows:tasks(where:$where,orderBy:{changedAt:{direction:desc,priority:1},id:{direction:asc,priority:0}},limit:${FOUND}){id title status type project}}`;
export const projectSearchQuery = `query MenuProjects($where:ProjectsFilters!){rows:projects(where:$where,limit:${FOUND}){id name lifecycle}}`;
// Pages by what they are called: every word in the title, slug or domain (`names`), matched before loom's limit.
export const pageSearchQuery = 'query MenuPages($query:String!,$first:Int){rows:memoryKnowledgeSearch(query:$query,first:$first,names:true){slug title domain}}';

export interface FoundTicket { id: string; title: string; status: string; type: string; project: string | null }
export interface FoundProject { id: string; name: string; lifecycle: string }
export interface FoundPage { slug: string; title: string; domain: string | null }
export interface Found<T> { status: 'idle' | 'loading' | 'live' | 'unavailable'; rows: T[] }

function useFound<T>(query: string, variables: Record<string, unknown>, pause: boolean): Found<T> {
  // Kept while new words load, so the menu does not empty and refill as the member types on.
  const read = useDataQuery<{ rows?: T[] | null }>(query, variables, { pause, keep: true });
  if (pause) return { status: 'idle', rows: [] };
  // An answer kept from earlier words while the new one comes (`settling`) is still shown, but is not yet the answer.
  if (read.status === 'live') return { status: read.settling ? 'loading' : 'live', rows: Array.isArray(read.data?.rows) ? read.data.rows : [] };
  return { status: read.status === 'loading' ? 'loading' : 'unavailable', rows: [] };
}

/** Tickets, projects and knowledge pages that match `words` (already quiet); nothing is asked for no words. */
export function useMenuSearch(words: string) {
  const pause = !words, like = { like: likePattern(words) };
  const tickets = useFound<FoundTicket>(ticketSearchQuery, { where: { OR: [{ id: like }, { title: like }] } }, pause);
  const projects = useFound<FoundProject>(projectSearchQuery, { where: { OR: [{ id: like }, { name: like }] } }, pause);
  const pages = useFound<FoundPage>(pageSearchQuery, { query: words, first: FOUND }, pause);
  return { tickets, projects, pages };
}

/** People's directory (memoryPeople, the people brick's read), paused until `on`: nothing at all is asked before.
 * `value` is one card a person (People's grouping), worked out once an answer and kept until the next answer, so
 * typing and moving the keys only score it. */
export function useDirectory(on: boolean): { status: 'idle' | 'loading' | 'live' | 'unavailable'; value?: Person[] } {
  const selection = memoryQueries.people();
  const read = useDataQuery<Record<string, unknown>>(selection.query, selection.variables, { pause: !on, keep: true });
  const data = read.status === 'live' ? read.data : undefined;
  const people = useMemo(() => {
    if (!data) return undefined;
    try { return contacts(selection.decode(data), 'all', '', '').map((g) => g.person); } catch { return null; }
    // The selection is the same read every time; the answer is what changes.
  }, [data]);
  if (!on) return { status: 'idle' };
  if (read.status !== 'live') return { status: read.status === 'loading' ? 'loading' : 'unavailable' };
  return people ? { status: 'live', value: people } : { status: 'unavailable' };
}
