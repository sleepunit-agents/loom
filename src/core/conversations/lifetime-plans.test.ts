/** The sweep's timer (lifetime.ts) runs after every write: each read it makes goes down an index, never the whole
 * table (t-2474, schema 62). Asked of SQLite with EXPLAIN QUERY PLAN on the statements the readers really run. */
import Database from 'better-sqlite3';
import { isNotNull } from 'drizzle-orm';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { createDataSchema, type DataDatabase } from '../data/database.js';
import { earliest } from '../data/earliest.js';
import { conversationSessions, messages } from '../data/schema.js';
import { handoffExpiries } from './handoff-words.js';
import { nextJobTraceExpiry } from './job-trace.js';
import { oldestPrivateBridgeWords } from './private-bridge-words.js';
import { privateInboxExpiries } from './private-inbox-words.js';
import { oldestConversationSession } from './sessions.js';

const at = '2026-11-15T00:00:00.000Z';
let client: Database.Database, db: DataDatabase;
beforeEach(() => { client = new Database(':memory:'); db = createDataSchema(client, () => at); });
afterEach(() => client.close());

/** The plan of every statement `read` prepares, one list of plan lines a statement. */
function plans(read: () => unknown): string[][] {
  const seen: string[] = [], prepare = client.prepare.bind(client);
  client.prepare = ((source: string) => { seen.push(source); return prepare(source); }) as typeof client.prepare;
  try { read(); } finally { client.prepare = prepare; }
  // The plan does not depend on the values bound, so any will do.
  return seen.map(source => (prepare('EXPLAIN QUERY PLAN ' + source).all(...Array((source.match(/\?/g) ?? []).length).fill(at)) as { detail: string }[])
    .map(row => row.detail));
}
/** Reads of a whole table. An ordered walk of an index that stops at its first row (`SCAN t USING … INDEX`, for
 * `ORDER BY … LIMIT 1`) is not one. */
const scans = (table: string, found: string[][]) => found.flat().filter(detail => new RegExp(`^SCAN ${table}(?! USING (COVERING )?INDEX)\\b`).test(detail));

it('reads the oldest step of the work trace and its earliest stamped limit each through its own index', () => {
  const found = plans(() => nextJobTraceExpiry(db));
  expect(found).toHaveLength(2);
  expect(found[0].join('\n')).toMatch(/SEARCH job_trace USING COVERING INDEX job_trace_at_idx/);
  expect(found[1].join('\n')).toMatch(/SEARCH job_trace USING COVERING INDEX job_trace_keep_until_idx/);
  expect(scans('job_trace', found)).toEqual([]);
});

it('reads the earliest message still holding words through the indexes of just those rows', () => {
  const held = isNotNull(messages.words);
  for (const [column, index] of [[messages.at, 'messages_words_at_idx'], [messages.keepUntil, 'messages_words_keep_until_idx']] as const) {
    const found = plans(() => earliest(db, messages, column, held));
    expect(found.flat().join('\n')).toMatch(new RegExp(`USING (COVERING )?INDEX ${index}`));
    expect(scans('messages', found)).toEqual([]);
  }
});

it('reads the inbox rows still holding words by their source, not the whole inbox', () => {
  for (const read of [() => handoffExpiries(db, 30), () => privateInboxExpiries(db, 30), () => oldestPrivateBridgeWords(db)]) {
    const found = plans(read);
    expect(found.flat().join('\n')).toMatch(/inbox_words_source_idx/);
    expect(scans('inbox', found)).toEqual([]);
  }
});

function sessions() {
  client.exec(`INSERT INTO agents(id,about,mark_bg,mark_fg,face_shape,face_eyes) VALUES ('art','','#000','#fff','pebble','dot');
    INSERT INTO conversations(id,agent,venue,place,label,started_at,last_at,turn_count) VALUES ('cv','art','loom','p','l','${at}','${at}',0)`);
  return (harness: string, startedAt: string) => db.insert(conversationSessions).values({ conversation: 'cv', harness, session: 's', files: Buffer.alloc(1), bytes: 1, startedAt }).run();
}

it('reads the oldest harness session through its start, never the session files', () => {
  sessions()('a', at);
  const found = plans(() => oldestConversationSession(db));
  // Its first value in text order, then the values in that value's second.
  expect(found).toHaveLength(2);
  expect(found[0].join('\n')).toMatch(/conversation_sessions_started_at_idx/);
  expect(found[1].join('\n')).toMatch(/SEARCH conversation_sessions USING COVERING INDEX conversation_sessions_started_at_idx \(started_at>\? AND started_at<\?\)/);
  expect(scans('conversation_sessions', found)).toEqual([]);
});

it('finds the earliest instant when times to the second and to the millisecond share its second', () => {
  const add = sessions();
  expect(oldestConversationSession(db)).toBeUndefined();
  // In text order `…:05.300Z` comes before `…:05Z`, which is the earlier time.
  add('a', '2026-11-15T10:00:05.300Z'); add('b', '2026-11-15T10:00:05Z'); add('c', '2026-11-15T10:00:06.000Z');
  expect(oldestConversationSession(db)).toBe(Date.parse('2026-11-15T10:00:05.000Z'));
  add('d', '2026-11-15T10:00:04.999Z');
  expect(oldestConversationSession(db)).toBe(Date.parse('2026-11-15T10:00:04.999Z'));
});
