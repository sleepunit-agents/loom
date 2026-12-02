import { Jobs } from '../../runtime/jobs.js';
import Database from 'better-sqlite3';
import { readFileSync, readdirSync } from 'node:fs';
import { afterEach, describe, expect, it } from 'vitest';
import { applyUpgrades, createDataSchema, dataDatabase, dataSchemaNumber, dataSchemaShape, recogniseDataSchema, upgradeDataSchema } from './database.js';

// The installation SQL exactly as each schema number shipped it, recovered from history and never edited.
// Adding upgrade step N+1 means checking today's assets/data/schema.sql in here as N+1.sql.
const shapes = new URL('./shipped-shapes/', import.meta.url);
const shipped = (number: number) => readFileSync(new URL(`${number}.sql`, shapes), 'utf8');
const installation = readFileSync(new URL('../../../assets/data/schema.sql', import.meta.url), 'utf8');
const numbers = Array.from({ length: dataSchemaNumber }, (_, index) => index + 1);
const at = '2026-11-15T00:00:00.000Z';

const opened: Database.Database[] = [];
afterEach(() => { for (const client of opened.splice(0)) client.close(); });
function open() { const client = new Database(':memory:'); client.pragma('foreign_keys = ON'); opened.push(client); return client; }
function fresh() { const client = open(); createDataSchema(client, () => at); return client; }
/** A household as the program at that schema number installed it. */
function household(number: number) {
  const client = open(); client.exec(shipped(number));
  const mark = client.prepare('INSERT INTO migrations (number, applied_at) VALUES (?, ?)');
  for (let step = 1; step <= number; step++) mark.run(step, at);
  return client;
}
const everything = (client: Database.Database) => client.prepare('SELECT type, name, sql FROM sqlite_schema ORDER BY rowid').all();

describe('upgrading a household database', () => {
  it('has the installation SQL of every shipped schema number, the newest being today\'s', () => {
    // Both lists in the same order: names sort as words, so 10.sql comes before 2.sql.
    expect(readdirSync(shapes).sort()).toEqual(numbers.map(number => `${number}.sql`).sort());
    // A change to the schema with no upgrade step fails here: the newest pinned shape is no longer what is installed.
    expect(shipped(dataSchemaNumber)).toBe(installation);
  });

  it.each(numbers)('brings a household installed at schema %i to exactly the shape of a fresh one', number => {
    const old = household(number);
    upgradeDataSchema(old, () => '2026-11-16T00:00:00.000Z');
    // Columns, defaults, keys, foreign keys with their actions, CHECKs, and each index and trigger as written, for every table.
    expect(dataSchemaShape(old)).toEqual(dataSchemaShape(fresh()));
    expect(old.prepare('SELECT number FROM migrations ORDER BY number').all()).toEqual(numbers.map(n => ({ number: n })));
    expect(old.pragma('foreign_key_check')).toEqual([]);
  });

  it('carries actual weekly and five-hour samples into the calendar on upgrade from 39', () => {
    const old=household(39);
    old.exec(`INSERT INTO members(id,role,joined_at) VALUES ('alex','owner','2025-01-01T00:00:00Z');
      INSERT INTO model_accounts(id,owner,provider,label,has_room) VALUES ('a','alex','example','Test',0);
      INSERT INTO account_week_readings(account,window,read_at,resets_at,usage) VALUES
        ('a','week','2025-01-01T10:00:00.000Z','2025-01-07T00:00:00.000Z',0.3);
      INSERT INTO model_account_windows(account,window,duration_ms,usage_read_at,resets_at,usage) VALUES
        ('a','session',18000000,'2025-01-01T10:15:00Z','2025-01-01T15:00:00Z',0.9),
        ('a','unread',18000000,NULL,NULL,NULL);`);
    upgradeDataSchema(old, () => at);
    expect(old.prepare('SELECT window,read_at,usage FROM account_calendar_readings ORDER BY read_at').all()).toEqual([
      {window:'week',read_at:'2025-01-01T10:00:00.000Z',usage:.3},
      {window:'session',read_at:'2025-01-01T10:15:00.000Z',usage:.9},
    ]);
  });

  it('leaves every device enrolled before schema 51 not told of replies, and starts with none queued', () => {
    const old = household(50);
    // The clock the installed triggers read is the program's; nothing is open on this database yet.
    old.function('loom_now', () => at);
    old.exec(`INSERT INTO members(id,role,joined_at) VALUES ('sam','member','${at}');
      INSERT INTO tokens(fingerprint,kind,member,label,created_at) VALUES ('t','owner','sam','Sam','${at}');
      INSERT INTO sessions(id,token,device,via,is_agent,issued_at,seen_at,proved_at) VALUES ('s','t','Browser','link',0,'${at}','${at}','${at}');
      INSERT INTO notification_devices(endpoint,member,session,keys,device,created_at,seen_at) VALUES ('https://push.invalid/old','sam','s','{}','Phone','${at}','${at}')`);
    applyUpgrades(old, 50, () => at, 51);
    expect(old.prepare('SELECT endpoint,replies FROM notification_devices').all()).toEqual([{endpoint:'https://push.invalid/old',replies:0}]);
    expect(old.prepare('SELECT count(*) AS n FROM notification_replies').get()).toEqual({n:0});
    expect(() => old.exec("UPDATE notification_devices SET replies=2")).toThrow(/CHECK/);
    const pinned = open(); pinned.exec(shipped(51));
    expect(dataSchemaShape(old)).toEqual(dataSchemaShape(pinned));
    expect(old.pragma('foreign_key_check')).toEqual([]);
  });

  it('deletes the agent-wide blueprints at schema 52, keeps the boards opened from them, and holds a new one to a member', () => {
    const old = household(51);
    old.function('loom_now', () => at);
    old.exec(`INSERT INTO members(id,role,joined_at) VALUES ('sam','member','${at}'),('kim','member','${at}');
      INSERT INTO agents(id,about,mark_bg,mark_fg,face_shape,face_eyes) VALUES ('art','','','','pebble','dot');
      INSERT INTO conversations(id,agent,member,venue,place,label,direct,started_at,last_at,turn_count) VALUES ('cv','art','sam','loom','p','',0,'${at}','${at}',0);
      INSERT INTO threads(id,conversation,title,titled_by,pinned,opened_at,last_at,read_seq,working,stop_requested) VALUES ('th','cv','T','member',0,'${at}','${at}',0,0,0);
      INSERT INTO blueprints(id,agent,name,description,parameters,design,created_at,uses) VALUES ('bp-old','art','pulse','For whom?','[]','[]','${at}',3);
      INSERT INTO boards(id,thread,title,blueprint,opened_at,trail_at,changed_at) VALUES ('bd','th','Pond','bp-old','${at}','${at}','${at}');
      INSERT INTO board_placements(id,board,brick,params,rank,placed_by_kind,placed_at) VALUES ('pl','bd','ticket','{"ticket":"t-1"}',0,'agent','${at}')`);
    applyUpgrades(old, 51, () => at, 52);
    // A blueprint never recorded the thread it was saved in, so none could be given its member: they are gone.
    expect(old.prepare('SELECT count(*) AS n FROM blueprints').get()).toEqual({ n: 0 });
    expect(old.prepare('SELECT id,title,blueprint FROM boards').all()).toEqual([{ id: 'bd', title: 'Pond', blueprint: null }]);
    expect(old.prepare('SELECT id FROM board_placements').all()).toEqual([{ id: 'pl' }]);
    const save = (id: string, member: string | null) => old.prepare("INSERT INTO blueprints(id,agent,member,name,description,parameters,design,created_at) VALUES (?,'art',?,'pulse','','[]','[]',?)").run(id, member, at);
    expect(() => save('bp-none', null)).toThrow(/NOT NULL/);
    expect(() => save('bp-ghost', 'nobody')).toThrow(/FOREIGN KEY/);
    save('bp-sam', 'sam'); save('bp-kim', 'kim');
    expect(() => save('bp-sam-2', 'sam')).toThrow(/UNIQUE/);
    old.exec("UPDATE boards SET blueprint='bp-sam'");
    const pinned = open(); pinned.exec(shipped(52));
    expect(dataSchemaShape(old)).toEqual(dataSchemaShape(pinned));
    expect(old.pragma('foreign_key_check')).toEqual([]);
  });

  it('adds schema 62\'s indexes, among them when each pull request kept before opened and closed, and keeps every row', () => {
    const old = household(61);
    old.function('loom_now', () => at);
    const head = 'a'.repeat(40), closed = '2026-11-16T00:00:00.000Z';
    for (const [number, state, closedAt] of [[3, 'open', null], [4, 'merged', closed], [5, 'closed', closed]] as const)
      old.prepare(`INSERT INTO changes(id,repository,number,title,body,url,state,draft,author_login,branch,head_commit,base_branch,checks,review,mergeable,waiting_on,opened_at,updated_at,closed_at)
        VALUES (?,'acme/app',?,'Pump','',?,?,0,'art-bot','art/t1',?,'next','passing','not_required','unknown','agent',?,?,?)`)
        .run(`github:acme/app#${number}`, number, `https://github.com/acme/app/pull/${number}`, state, head, at, closedAt ?? at, closedAt);
    const before = old.prepare('SELECT * FROM changes ORDER BY id').all();
    applyUpgrades(old, 61, () => at, 62);
    expect(old.prepare('SELECT * FROM changes ORDER BY id').all()).toEqual(before);
    const indexes = old.prepare(`SELECT name FROM sqlite_schema WHERE type = 'index' AND name IN (${Array(8).fill('?').join(',')}) ORDER BY name`)
      .all('changes_opened_at_idx', 'changes_closed_at_idx', 'jobs_queued_at_idx', 'job_trace_at_idx', 'messages_words_at_idx', 'messages_words_keep_until_idx',
        'inbox_words_source_idx', 'conversation_sessions_started_at_idx') as { name: string }[];
    expect(indexes).toHaveLength(8);
    const plan = (old.prepare('EXPLAIN QUERY PLAN SELECT count(*) FROM changes WHERE opened_at >= ? OR closed_at >= ?').all(closed, closed) as { detail: string }[]).map(row => row.detail).join('\n');
    expect(plan).toMatch(/changes_opened_at_idx/);
    expect(plan).toMatch(/changes_closed_at_idx/);
    expect(old.prepare('SELECT count(*) AS n FROM changes WHERE opened_at >= ? OR closed_at >= ?').get(closed, closed)).toEqual({ n: 2 });
    const pinned = open(); pinned.exec(shipped(62));
    expect(dataSchemaShape(old)).toEqual(dataSchemaShape(pinned));
    expect(old.pragma('foreign_key_check')).toEqual([]);
  });

  it('backfills automatic decider provenance once while retaining owner answers and all denials', () => {
    const old=household(59);old.function('loom_now',()=>at);
    old.exec(`INSERT INTO members(id,role,joined_at) VALUES ('owner','owner','${at}');
      INSERT INTO agents(id,about,mark_bg,mark_fg,face_shape,face_eyes) VALUES ('art','','#000','#fff','pebble','dot');`);
    const notes=['Review loop permits this exact head on the owner’s word','Standing do rule project:pond for owner, set by owner','owner','Standing tell rule * for owner, set by owner'];
    for(let i=0;i<notes.length;i++){
      old.prepare(`INSERT INTO approvals(id,kind,target,what,why,agent,asked_from,acting_for,state,minutes,ask,if_yes,if_no,details,decided_by,asked_at)
        VALUES (?,'merge',?,'Merge','Review','art','terminal','agent:art',?,30,'Merge?','Merge','Wait','','owner',?)`).run('a'+i,'github:acme/app#3@'+'a'.repeat(40),i===3?'denied':'allowed',at);
      old.prepare(`INSERT INTO approval_record(seq,at,event,approval,agent,note) VALUES (?,?,'allow',?,'art',?)`).run(i+1,at,'a'+i,notes[i]);
    }
    old.prepare(`INSERT INTO approval_record(seq,at,event,approval,agent,note) VALUES (5,?,'deny','a3','art','owner')`).run(at);
    const history=old.prepare('SELECT * FROM approval_record').all();
    applyUpgrades(old,59,()=>at,60);
    expect(old.prepare('SELECT id,decided_by FROM approvals ORDER BY id').all()).toEqual([
      {id:'a0',decided_by:null},{id:'a1',decided_by:null},{id:'a2',decided_by:'owner'},{id:'a3',decided_by:'owner'}]);
    expect(old.prepare('SELECT * FROM approval_record').all()).toEqual(history);
    expect(old.pragma('foreign_key_check')).toEqual([]);
  });

  it('keeps every review round before schema 59 as a review that is no loop step, and holds the loop\'s columns to their CHECKs', () => {
    const old = household(58);
    old.function('loom_now', () => at);
    const head = 'a'.repeat(40);
    old.exec(`INSERT INTO agents(id,about,mark_bg,mark_fg,face_shape,face_eyes) VALUES ('art','','#000','#fff','pebble','dot');
      INSERT INTO jobs(id,agent,state,title,brief,model,started_by_kind,started_by,house_repository,house_file,house_branch,queued_at)
      VALUES ('j-1','art','done','Review','','m','agent','art','','','','${at}');
      INSERT INTO changes(id,repository,number,title,body,url,state,draft,author_login,branch,head_commit,base_branch,checks,review,mergeable,waiting_on,opened_at,updated_at)
      VALUES ('github:acme/app#3','acme/app',3,'Pump','','https://github.com/acme/app/pull/3','open',0,'art-bot','art/t1','${head}','next','passing','not_required','unknown','agent','${at}','${at}');
      INSERT INTO change_review_rounds(job,change,head_commit,tier,round,requested_at,completed_at,verdict,findings)
      VALUES ('j-1','github:acme/app#3','${head}','medium',1,'${at}','${at}','CLEAR','Loom line.')`);
    old.exec(`INSERT INTO inbox(id,to_kind,"to",source,source_id,from_kind,from_id,words,at,changed_at,state) VALUES ('review-input','agent','art','handoff','input','agent','art','old sealed brief','${at}','${at}','waiting')`);
    const beforeInbox = old.prepare('SELECT * FROM inbox').get();
    const before = old.prepare('SELECT * FROM change_review_rounds').get();
    applyUpgrades(old, 58, () => at, 59);
    expect(old.prepare('SELECT * FROM change_review_rounds').get()).toEqual({ ...before as object, kind: 'review', step: null, seat: null, author_family: null, family: null,
      critical: null, major: null, minor: null, nit: null, ruling: null, open_findings: null, contract: null });
    expect(old.prepare('SELECT * FROM inbox').get()).toEqual({ ...beforeInbox as object, review_contract: null, review_request_hash: null });
    for (const set of [`kind='other'`, 'step=0', 'seat=3', 'critical=-1', 'major=1.5', `ruling='CLEAR'`])
      expect(() => old.exec(`UPDATE change_review_rounds SET ${set}`), set).toThrow(/CHECK/);
    const pinned = open(); pinned.exec(shipped(59));
    expect(dataSchemaShape(old)).toEqual(dataSchemaShape(pinned));
    expect(old.pragma('foreign_key_check')).toEqual([]);
  });

  it('keeps every usage window before schema 58 as the whole account\'s, and indexes the attempts that ended on a limit', () => {
    const old = household(57);
    old.function('loom_now', () => at);
    old.exec(`INSERT INTO members(id,role,joined_at) VALUES ('m-1','owner','${at}');
      INSERT INTO model_accounts(id,owner,label,provider,has_room) VALUES ('acct-1','m-1','Claude','anthropic',1);
      INSERT INTO model_account_windows(account,window,usage,usage_read_at,resets_at,duration_ms) VALUES ('acct-1','week',0.4,'${at}','2026-12-01T00:00:00.000Z',604800000)`);
    applyUpgrades(old, 57, () => at, 58);
    expect(old.prepare('SELECT account,window,scope FROM model_account_windows').all()).toEqual([{ account: 'acct-1', window: 'week', scope: null }]);
    old.exec(`INSERT INTO model_account_windows(account,window,usage,usage_read_at,resets_at,duration_ms,scope) VALUES ('acct-1','week-opus',0.9,'${at}','2026-12-01T00:00:00.000Z',604800000,'opus')`);
    expect(() => old.exec(`UPDATE model_account_windows SET scope='' WHERE window='week'`)).toThrow(/CHECK/);
    expect(old.prepare('SELECT count(*) AS n FROM jobs WHERE limited_until IS NOT NULL').get()).toEqual({ n: 0 });
    const plan = old.prepare(`EXPLAIN QUERY PLAN SELECT account FROM jobs WHERE limited_until IS NOT NULL AND limited_until > ?`).all('x') as { detail: string }[];
    expect(plan.map(row => row.detail).join(' ')).toMatch(/jobs_limited_idx/);
    // No job queued before waits on a hold; the starts on an account are counted through their own index.
    expect(old.prepare('SELECT count(*) AS n FROM jobs WHERE held_until IS NOT NULL').get()).toEqual({ n: 0 });
    expect(() => old.exec(`INSERT INTO agents(id,about,mark_bg,mark_fg,face_shape,face_eyes) VALUES ('art','','#000','#fff','pebble','dot');
      INSERT INTO jobs(id,agent,state,title,brief,model,started_by_kind,started_by,house_repository,house_file,house_branch,queued_at,held_until)
      VALUES ('j','art','queued','t','','m','agent','art','','','','${at}','soon')`)).toThrow(/CHECK/);
    const starts = old.prepare(`EXPLAIN QUERY PLAN SELECT claimed_at FROM jobs WHERE account IN ('acct-1') AND claimed_at IS NOT NULL AND claimed_at >= ?`).all('x') as { detail: string }[];
    expect(starts.map(row => row.detail).join(' ')).toMatch(/jobs_account_claimed_idx/);
    const pinned = open(); pinned.exec(shipped(58));
    expect(dataSchemaShape(old)).toEqual(dataSchemaShape(pinned));
    expect(old.pragma('foreign_key_check')).toEqual([]);
  });

  it('gives every board and blueprint kept before schema 57 the focus layout, and holds the layout to the fixed list', () => {
    const old = household(56);
    old.function('loom_now', () => at);
    old.exec(`INSERT INTO agents(id,about,mark_bg,mark_fg,face_shape,face_eyes) VALUES ('art','','#000','#fff','pebble','dot');
      INSERT INTO members(id,role,joined_at) VALUES ('m-1','owner','${at}');
      INSERT INTO conversations(id,agent,venue,place,label,started_at,last_at,turn_count,member) VALUES ('cv-1','art','loom','["th-1"]','Boards','${at}','${at}',0,'m-1');
      INSERT INTO threads(id,conversation,title,titled_by,pinned,opened_at,last_at,read_seq,working,stop_requested) VALUES ('th-1','cv-1','Boards','member',0,'${at}','${at}',0,0,0);
      INSERT INTO blueprints(id,agent,member,name,description,parameters,design,created_at) VALUES ('bp-1','art','m-1','Weekly','','[]','[]','${at}');
      INSERT INTO boards(id,thread,title,blueprint,revision,agent_seen,opened_at,trail_at,changed_at) VALUES ('bd-1','th-1','Old','bp-1',3,2,'${at}','${at}','${at}')`);
    applyUpgrades(old, 56, () => at, 57);
    expect(old.prepare('SELECT id,title,blueprint,revision,agent_seen,layout FROM boards').all()).toEqual([{ id: 'bd-1', title: 'Old', blueprint: 'bp-1', revision: 3, agent_seen: 2, layout: 'focus' }]);
    expect(old.prepare('SELECT id,name,layout FROM blueprints').all()).toEqual([{ id: 'bp-1', name: 'Weekly', layout: 'focus' }]);
    old.exec(`UPDATE boards SET layout='compare'`);
    expect(() => old.exec(`UPDATE boards SET layout='gallery'`)).toThrow(/CHECK/);
    expect(() => old.exec(`UPDATE blueprints SET layout='gallery'`)).toThrow(/CHECK/);
    const pinned = open(); pinned.exec(shipped(57));
    expect(dataSchemaShape(old)).toEqual(dataSchemaShape(pinned));
    expect(old.pragma('foreign_key_check')).toEqual([]);
  });

  it('adds an empty frozen review record at schema 56 that holds a filed verdict only with its answer erased', () => {
    const old = household(55);
    old.function('loom_now', () => at);
    applyUpgrades(old, 55, () => at, 56);
    expect(old.prepare('SELECT * FROM frozen_review_results').all()).toEqual([]);
    old.exec(`INSERT INTO agents(id,about,mark_bg,mark_fg,face_shape,face_eyes) VALUES ('art','','#000','#fff','pebble','dot');
      INSERT INTO jobs(id,agent,title,state,brief,model,started_by_kind,started_by,house_repository,house_file,house_branch,queued_at)
        VALUES ('job-review','art','Review','running','','m','agent','art','r','Housefile','next','${at}');
      INSERT INTO frozen_review_results(job,answer,answered_at,tree) VALUES ('job-review',x'00','${at}','same')`);
    // Filed while its answer is still held: refused. Filed with the answer erased: kept.
    expect(() => old.exec(`UPDATE frozen_review_results SET verdict='CLEAR',filed_at='${at}'`)).toThrow(/CHECK/);
    old.exec(`UPDATE frozen_review_results SET verdict='CLEAR',filed_at='${at}',answer=NULL`);
    expect(() => old.exec(`UPDATE frozen_review_results SET tree='other'`)).toThrow(/CHECK/);
    const pinned = open(); pinned.exec(shipped(56));
    expect(dataSchemaShape(old)).toEqual(dataSchemaShape(pinned));
    expect(old.pragma('foreign_key_check')).toEqual([]);
  });

  it('reads every step kept before schema 55 as a tool step, and keeps the rest of its row', () => {
    const old = household(54);
    old.function('loom_now', () => at);
    old.exec(`INSERT INTO agents(id,about,mark_bg,mark_fg,face_shape,face_eyes) VALUES ('art','','#000','#fff','pebble','dot');
      INSERT INTO conversations(id,agent,venue,place,label,started_at,last_at,turn_count) VALUES ('cv-child','art','handoff','["codex-review","job-parent"]','Child','${at}','${at}',0);
      INSERT INTO jobs(id,agent,title,state,brief,model,started_by_kind,started_by,house_repository,house_file,house_branch,queued_at,conversation)
        VALUES ('job-child','art','Build','running','','m','agent','art','r','Housefile','next','${at}','cv-child');
      INSERT INTO job_trace(conversation,seq,job,at,tool,card_state,client_id,words,keep_until) VALUES ('cv-child',1,'job-child','${at}','Terminal','done','job-child:pair.1',x'00','${at}')`);
    applyUpgrades(old, 54, () => at, 55);
    expect(old.prepare('SELECT seq,tool,card_state,client_id,hex(words) AS words,kind FROM job_trace').all()).toEqual([{ seq: 1, tool: 'Terminal', card_state: 'done', client_id: 'job-child:pair.1', words: '00', kind: 'tool' }]);
    old.exec(`INSERT INTO job_trace(conversation,seq,job,at,tool,card_state,client_id,words,keep_until,kind) VALUES ('cv-child',2,'job-child','${at}','Words','done','job-child:say.1',x'00','${at}','words')`);
    expect(() => old.exec(`INSERT INTO job_trace(conversation,seq,job,at,tool,card_state,client_id,words,keep_until,kind) VALUES ('cv-child',3,'job-child','${at}','Words','done','job-child:say.2',x'00','${at}','chatter')`)).toThrow(/CHECK/);
    const pinned = open(); pinned.exec(shipped(55));
    expect(dataSchemaShape(old)).toEqual(dataSchemaShape(pinned));
    expect(old.pragma('foreign_key_check')).toEqual([]);
  });

  it('binds no step kept before schema 63 to a note, so none is attributed to anybody, and keeps the rest of its row', () => {
    const old = household(62);
    old.function('loom_now', () => at);
    old.exec(`INSERT INTO agents(id,about,mark_bg,mark_fg,face_shape,face_eyes) VALUES ('art','','#000','#fff','pebble','dot');
      INSERT INTO conversations(id,agent,venue,place,label,started_at,last_at,turn_count) VALUES ('cv-child','art','handoff','["codex-review","job-parent"]','Child','${at}','${at}',0);
      INSERT INTO jobs(id,agent,title,state,brief,model,started_by_kind,started_by,house_repository,house_file,house_branch,queued_at,conversation)
        VALUES ('job-child','art','Build','running','','m','agent','art','r','Housefile','next','${at}','cv-child');
      INSERT INTO inbox(id,to_kind,"to",conversation,source,source_id,from_kind,from_id,words,at,changed_at,state) VALUES ('note','agent','art','cv-child','handoff','session-note:n','person','alice','sealed','${at}','${at}','done');
      INSERT INTO job_trace(conversation,seq,job,at,tool,card_state,client_id,words,keep_until,kind) VALUES
        ('cv-child',1,'job-child','${at}','Session note','done','job-child:session-note:n',x'00','${at}','tool'),
        ('cv-child',2,'job-child','${at}','Words','done','job-child:say.1',x'01','${at}','words')`);
    applyUpgrades(old, 62, () => at, 63);
    expect(old.prepare('SELECT seq,tool,card_state,client_id,hex(words) AS words,kind,note_item FROM job_trace ORDER BY seq').all()).toEqual([
      { seq: 1, tool: 'Session note', card_state: 'done', client_id: 'job-child:session-note:n', words: '00', kind: 'tool', note_item: null },
      { seq: 2, tool: 'Words', card_state: 'done', client_id: 'job-child:say.1', words: '01', kind: 'words', note_item: null }]);
    const pinned = open(); pinned.exec(shipped(63));
    expect(dataSchemaShape(old)).toEqual(dataSchemaShape(pinned));
    expect(old.pragma('foreign_key_check')).toEqual([]);
  });

  it('adds schema 64\'s indexes on a conversation\'s jobs and the mail each job took, and keeps every row', () => {
    const old = household(63);
    old.function('loom_now', () => at);
    old.exec(`INSERT INTO agents(id,about,mark_bg,mark_fg,face_shape,face_eyes) VALUES ('art','','#000','#fff','pebble','dot');
      INSERT INTO conversations(id,agent,venue,place,label,started_at,last_at,turn_count) VALUES ('cv','art','wake','lane','Lane','${at}','${at}',0);
      INSERT INTO jobs(id,agent,title,state,brief,model,started_by_kind,started_by,house_repository,house_file,house_branch,queued_at,conversation)
        VALUES ('job','art','Lane','done','','m','agent','art','r','Housefile','next','${at}','cv');
      INSERT INTO inbox(id,to_kind,"to",conversation,job,source,source_id,from_kind,at,changed_at,state) VALUES ('mail','agent','art','cv','job','trigger','lane:1','schedule','${at}','${at}','done');`);
    const before = [old.prepare('SELECT * FROM jobs').all(), old.prepare('SELECT * FROM inbox').all()];
    applyUpgrades(old, 63, () => at, 64);
    expect([old.prepare('SELECT * FROM jobs').all(), old.prepare('SELECT * FROM inbox').all()]).toEqual(before);
    const plan = (source: string) => (old.prepare('EXPLAIN QUERY PLAN ' + source).all() as { detail: string }[]).map(row => row.detail).join('\n');
    expect(plan(`SELECT id FROM jobs WHERE conversation = 'cv'`)).toMatch(/jobs_conversation_idx/);
    expect(plan(`SELECT id FROM inbox WHERE conversation = 'cv' AND job = 'job' AND source = 'trigger'`)).toMatch(/inbox_job_idx/);
    const pinned = open(); pinned.exec(shipped(64));
    expect(dataSchemaShape(old)).toEqual(dataSchemaShape(pinned));
    expect(old.pragma('foreign_key_check')).toEqual([]);
  });

  it('gives schema 65\'s boards a parent, a purpose and a visit, every board kept before a line of work, and keeps every change row', () => {
    const old = household(64);
    old.function('loom_now', () => at);
    old.exec(`INSERT INTO members(id,role,joined_at) VALUES ('sam','member','${at}');
      INSERT INTO agents(id,about,mark_bg,mark_fg,face_shape,face_eyes) VALUES ('art','','','','pebble','dot');
      INSERT INTO conversations(id,agent,member,venue,place,label,direct,started_at,last_at,turn_count) VALUES ('cv','art','sam','loom','p','',0,'${at}','${at}',0);
      INSERT INTO threads(id,conversation,title,titled_by,pinned,opened_at,last_at,read_seq,working,stop_requested) VALUES ('th','cv','T','member',0,'${at}','${at}',0,0,0);
      INSERT INTO boards(id,thread,title,opened_at,trail_at,changed_at) VALUES ('bd-1','th','Pond','${at}','${at}','${at}'),('bd-2','th','Gate','${at}','${at}','${at}');
      INSERT INTO board_changes(board,revision,seq,at,actor_kind,change) VALUES ('bd-1',1,0,'${at}','agent','open'),('bd-2',1,0,'${at}','member','open');`);
    const changes = old.prepare('SELECT * FROM board_changes ORDER BY board').all();
    applyUpgrades(old, 64, () => at, 65);
    // Every board kept before is a line of work with no purpose and no visit; no change row is lost or altered.
    expect(old.prepare('SELECT id, parent, purpose_kind, purpose_ref, visited_at, purpose_handled_at, closed_at FROM boards ORDER BY id').all()).toEqual([
      { id: 'bd-1', parent: null, purpose_kind: null, purpose_ref: null, visited_at: null, purpose_handled_at: null, closed_at: null },
      { id: 'bd-2', parent: null, purpose_kind: null, purpose_ref: null, visited_at: null, purpose_handled_at: null, closed_at: null }]);
    expect(old.prepare('SELECT * FROM board_changes ORDER BY board').all()).toEqual(changes);
    // loom may now close a board; anyone else still may not act as it.
    old.exec(`INSERT INTO board_changes(board,revision,seq,at,actor_kind,change) VALUES ('bd-1',2,0,'${at}','loom','close')`);
    expect(() => old.exec(`INSERT INTO board_changes(board,revision,seq,at,actor_kind,change) VALUES ('bd-1',3,0,'${at}','nobody','close')`)).toThrow();
    expect(() => old.exec(`UPDATE boards SET purpose_kind = 'review' WHERE id = 'bd-2'`)).toThrow();
    const pinned = open(); pinned.exec(shipped(65));
    expect(dataSchemaShape(old)).toEqual(dataSchemaShape(pinned));
    expect(old.pragma('foreign_key_check')).toEqual([]);
  });

  it('adds schema 66\'s service connections empty, leaves every kit and its grants as they were, and holds each record to its kind', () => {
    const old = household(65);
    old.function('loom_now', () => at);
    old.exec(`INSERT INTO members(id,role,joined_at) VALUES ('sam','owner','${at}');
      INSERT INTO agents(id,about,mark_bg,mark_fg,face_shape,face_eyes) VALUES ('art','','','','pebble','dot');
      INSERT INTO projects(id,name) VALUES ('pond','Pond');
      INSERT INTO agent_kits(agent,kit,tools) VALUES ('art','pond-read','[]');
      INSERT INTO agent_kit_projects(agent,kit,project) VALUES ('art','pond-read','pond');`);
    const kits = old.prepare('SELECT * FROM agent_kits').all(), grants = old.prepare('SELECT * FROM agent_kit_projects').all();
    applyUpgrades(old, 65, () => at, 66);
    expect(old.prepare('SELECT * FROM agent_kits').all()).toEqual(kits);
    expect(old.prepare('SELECT * FROM agent_kit_projects').all()).toEqual(grants);
    for (const table of ['service_connections', 'service_verbs', 'service_grants', 'service_links', 'service_uses'])
      expect(old.prepare(`SELECT count(*) AS n FROM ${table}`).get()).toEqual({ n: 0 });
    old.pragma('foreign_keys = ON');
    old.exec(`INSERT INTO service_connections(id,kind,base_url,secrets,approved_by,approved_at) VALUES ('pond-read','http','https://pond.example','{"TOKEN":"pond-read"}','sam','${at}');
      INSERT INTO service_verbs(connection,name,description,shape,approved_by,approved_at) VALUES ('pond-read','status','Read a deployment','{"kind":"http","method":"GET","path":"/api/status"}','sam','${at}');
      INSERT INTO service_grants(id,connection,verb,agent,to_kind,project,fixed,approved_by,approved_at) VALUES ('g1','pond-read','status','art','project','pond','{"deployment":"et-livonia"}','sam','${at}');
      INSERT INTO service_grants(id,connection,agent,to_kind,member,fixed,approved_by,approved_at) VALUES ('g2','pond-read','art','member','sam','{}','sam','${at}')`);
    // An HTTP connection has no image and a program connection no URL; a grant names exactly the grantee of its kind.
    expect(() => old.exec(`INSERT INTO service_connections(id,kind,base_url,image,secrets,approved_by,approved_at) VALUES ('x','http','https://x.example','sha256:1','{}','sam','${at}')`)).toThrow();
    expect(() => old.exec(`INSERT INTO service_connections(id,kind,secrets,approved_by,approved_at) VALUES ('y','program','{}','sam','${at}')`)).toThrow();
    expect(() => old.exec(`INSERT INTO service_grants(id,connection,verb,agent,to_kind,project,member,fixed,approved_by,approved_at) VALUES ('g3','pond-read','status','art','project','pond','sam','{}','sam','${at}')`)).toThrow();
    expect(() => old.exec(`INSERT INTO service_grants(id,connection,verb,agent,to_kind,project,fixed,approved_by,approved_at) VALUES ('g4','pond-read','alerts','art','project','pond','{}','sam','${at}')`)).toThrow();
    // A person links one account to a connection, and removing the connection removes what hangs from it.
    old.exec(`INSERT INTO service_links(id,connection,person_kind,person,secret,scopes,linked_at) VALUES ('l1','pond-read','member','sam','link-1','[]','${at}')`);
    expect(() => old.exec(`INSERT INTO service_links(id,connection,person_kind,person,secret,scopes,linked_at) VALUES ('l2','pond-read','member','sam','link-2','[]','${at}')`)).toThrow();
    old.exec(`DELETE FROM service_connections WHERE id = 'pond-read'`);
    for (const table of ['service_verbs', 'service_grants', 'service_links'])
      expect(old.prepare(`SELECT count(*) AS n FROM ${table}`).get()).toEqual({ n: 0 });
    const pinned = open(); pinned.exec(shipped(66));
    expect(dataSchemaShape(old)).toEqual(dataSchemaShape(pinned));
    expect(old.pragma('foreign_key_check')).toEqual([]);
  });

  it('gives every job that ended before schema 54 no reason for its failure, and keeps the rest of its row', () => {
    const old = household(53);
    old.function('loom_now', () => at);
    old.exec(`INSERT INTO agents(id,about,mark_bg,mark_fg,face_shape,face_eyes) VALUES ('art','','#000','#fff','pebble','dot');
      INSERT INTO jobs(id,agent,title,state,brief,model,started_by_kind,started_by,house_repository,house_file,house_branch,exit_code,exit_by,queued_at,ended_at)
        VALUES ('job-old','art','Build','failed','','m','agent','art','r','Housefile','next',14,'body','${at}','${at}')`);
    applyUpgrades(old, 53, () => at, 54);
    expect(old.prepare('SELECT id,state,exit_code,exit_by,failed_reason,failed_detail FROM jobs').all()).toEqual([{ id: 'job-old', state: 'failed', exit_code: 14, exit_by: 'body', failed_reason: null, failed_detail: null }]);
    old.exec(`UPDATE jobs SET failed_reason='usage-limit', failed_detail='{"resetsAt":"2026-11-28T01:00:00.000Z"}'`);
    const pinned = open(); pinned.exec(shipped(54));
    expect(dataSchemaShape(old)).toEqual(dataSchemaShape(pinned));
    expect(old.pragma('foreign_key_check')).toEqual([]);
  });

  it('leaves the sign-in diagnosis unknown for preexisting unplaced jobs', () => {
    const old = household(38);
    old.exec(`INSERT INTO agents (id,about,mark_bg,mark_fg,face_shape,face_eyes) VALUES ('art','','','','pebble','dot');
      INSERT INTO jobs (id,agent,state,title,brief,model,started_by_kind,started_by,house_repository,house_file,house_branch,queued_at,exit_by,exit_code)
      VALUES ('earlier','art','failed','Earlier job','','model','agent','art','','','main','${at}','loom',31)`);
    upgradeDataSchema(old, () => at);
    expect(old.prepare('SELECT id,title,state,exit_code,sign_in_blocked FROM jobs').all()).toEqual([
      {id:'earlier',title:'Earlier job',state:'failed',exit_code:31,sign_in_blocked:0}
    ]);
    expect(dataSchemaShape(old)).toEqual(dataSchemaShape(fresh()));
  });

  it('starts backlog coverage at the upgrade, preserves existing tickets and records later moves and reopens',()=>{
    const old=household(43), baseline='2026-11-21T00:00:00.000Z', later='2026-11-22T00:00:00.000Z';
    old.exec("insert into projects(id,name) values ('pond','Pond'),('loom','Loom')");
    old.prepare("insert into members(id,role,joined_at) values ('sam','member',?)").run(at);
    old.prepare("insert into tasks(id,title,goal,why,project,owner_kind,owner,created_by_kind,created_by,status,created_at,changed_at,closed_at) values ('legacy','Imported','Restore','Recovery','pond','member','sam','member','sam','closed',?,?,?)").run(at,at,at);
    upgradeDataSchema(old,()=>baseline);
    dataDatabase(old,()=>later);
    old.exec("update tasks set status='open',closed_at=null where id='legacy'");
    old.exec("update tasks set project='loom' where id='legacy'");
    old.exec("update tasks set title='Renamed',status='open' where id='legacy'");
    expect(old.prepare('select project,open,at from task_backlog_events order by seq').all()).toEqual([
      {project:'pond',open:0,at:baseline},{project:'pond',open:1,at:later},{project:'loom',open:1,at:later},
    ]);
  });

  it('keeps authored words, original private sources and deleted sequence high water from schema 42', async () => {
    const old = household(42), db = dataDatabase(old, () => at);
    old.prepare("insert into members(id,role,joined_at) values ('sam','member',?)").run(at);
    old.exec("insert into agents(id,about,mark_bg,mark_fg,face_shape,face_eyes) values ('art','','','','pebble','dot')");
    const { Threads } = await import('../conversations/threads.js');
    const source = new Threads(db, () => at).open({agent:'art', member:'sam', title:'Terminal', venue:'terminal'}).id;
    old.prepare("insert into agent_post_threads(id,source,title) values ('activity',?,x'61')").run(source);
    const insert = old.prepare("insert into agent_posts(thread,source,at,words) values ('activity',?,?,x'62')");
    insert.run(source,at);
    insert.run(source,at);
    old.exec('delete from agent_posts where seq=2');
    old.prepare("insert into agent_post_names(thread,source,title) values ('activity',?,x'63')").run(source);
    upgradeDataSchema(old, () => at);
    expect(old.prepare('select * from agent_post_sources').all()).toEqual([{id:source,conversation_thread:source,agent:null,task:null,project:null}]);
    expect(old.prepare('select seq,hex(words) as words from agent_posts').all()).toEqual([{seq:1,words:'62'}]);
    expect(old.prepare('select hex(title) from agent_post_names').pluck().get()).toBe('63');
    expect(insert.run(source,at).lastInsertRowid).toBe(3);
    expect(old.pragma('foreign_key_check')).toEqual([]);
  });

  it('posts to an existing terminal conversation after schema 36 upgrades', async () => {
    const old = household(36);
    const db = dataDatabase(old, () => at);
    old.prepare("insert into members (id,role,joined_at) values ('sam','member',?)").run(at);
    old.exec("insert into agents (id,about,mark_bg,mark_fg,face_shape,face_eyes) values ('art','','','','pebble','dot')");
    const { Threads } = await import('../conversations/threads.js');
    const source = new Threads(db, () => at).open({ agent:'art', member:'sam', title:'Terminal', venue:'terminal' });
    upgradeDataSchema(old, () => at);
    const { prepareAgentPost } = await import('../conversations/agent-posts.js');
    const key = { seal:async (s:string)=>Buffer.from(s), open:async (b:Uint8Array)=>Buffer.from(b).toString(), hash:(s:string)=>s };
    const activity = (await prepareAgentPost(db,key,source.id,{action:'open',words:'Boot console'}))(at);
    (await prepareAgentPost(db,key,source.id,{action:'reply',thread:activity,words:'Done'}))(at);
    expect(old.prepare('select source from agent_posts order by seq').pluck().all()).toEqual([source.id,source.id]);
  });

  it('preserves admission and leaves the last refresh outcome unknown for older accounts', () => {
    const old = household(30);
    old.prepare("INSERT INTO members (id, role, joined_at) VALUES ('sam', 'owner', ?)").run(at);
    const add = old.prepare("INSERT INTO model_accounts (id,owner,provider,label,has_room) VALUES (?, 'sam', 'provider', 'Account', ?)");
    add.run('available', 1);
    add.run('blocked', 0);
    upgradeDataSchema(old);
    expect(old.prepare('SELECT id, has_room, usage_read_succeeded FROM model_accounts ORDER BY id').all()).toEqual([
      {id:'available',has_room:1,usage_read_succeeded:0},
      {id:'blocked',has_room:0,usage_read_succeeded:0},
    ]);
  });

  it('preserves schedule history and releases a removed name only on its own clock', () => {
    const old = household(29);
    for (const agent of ['fern','birch']) old.prepare(
      "INSERT INTO agents (id,about,mark_bg,mark_fg,face_shape,face_eyes) VALUES (?,'','','','pebble','dot')"
    ).run(agent);
    const insert = `INSERT INTO triggers (id,owner_kind,owner,to_kind,"to",source_kind,times,lifespan,target_kind,
      note,enabled,state,created_at,changed_at`;
    const values = "VALUES (?, 'agent', ?, 'agent', ?, 'time', '12:00', 'until-stopped', 'inbox', '', 1, 'standing', ?, ?";
    old.prepare(insert + ') ' + values + ')').run('nightly','fern','fern',at,at);
    old.prepare("UPDATE triggers SET watches='park-approval:existing' WHERE id='nightly'").run();
    old.prepare("INSERT INTO trigger_log (seq,trigger,at,event,note) VALUES (1,'nightly',?,'fired','first')").run(at);
    upgradeDataSchema(old);
    expect(old.prepare("SELECT parked,watches FROM triggers WHERE id='nightly'").get()).toEqual({parked:0,watches:'park-approval:existing'});
    const create = old.prepare(insert + ',schedule_name) ' + values + ',?)');
    const add = (id: string, agent: string) => create.run(id,agent,agent,at,at,'nightly');
    add('birch-first','birch');
    expect(() => add('fern-second','fern')).toThrow(/unique/i);
    expect(() => old.prepare("UPDATE triggers SET schedule_removed_at=? WHERE id='nightly'").run(at)).toThrow(/check/i);
    old.prepare("UPDATE triggers SET schedule_removed_at=?, enabled=0, state='stopped' WHERE id='nightly'").run(at);
    add('fern-second','fern');
    expect(() => add('birch-second','birch')).toThrow(/unique/i);
    expect(old.prepare('SELECT trigger,note FROM trigger_log').all()).toEqual([{trigger:'nightly',note:'first'}]);
    expect(old.pragma('foreign_key_check')).toEqual([]);
  });

  it('keeps an existing handoff immediately runnable when upgrading schema 27', () => {
    const old = household(27);
    old.exec(`INSERT INTO agents (id, about, mark_bg, mark_fg, face_shape, face_eyes) VALUES ('art', '', '', '', 'pebble', 'dot');
      INSERT INTO conversations (id, agent, venue, place, label, direct, started_at, last_at, turn_count)
        VALUES ('child', 'art', 'handoff', 'prior-job', 'Report', 0, '${at}', '${at}', 0);
      INSERT INTO inbox (id, to_kind, "to", conversation, source, from_kind, from_id, at, changed_at, state)
        VALUES ('brief', 'agent', 'art', 'child', 'handoff', 'agent', 'art', '${at}', '${at}', 'waiting');
      INSERT INTO agent_models (agent, model, position) VALUES ('art', 'model', 0);
      INSERT INTO agent_run_settings (agent, house_repository, house_file, house_branch, nested_containers, gpu)
        VALUES ('art', 'fixture', 'Housefile', 'main', 0, 0)`);
    upgradeDataSchema(old, () => at);
    expect(old.prepare("SELECT handoff_not_before FROM conversations WHERE id = 'child'").get()).toEqual({handoff_not_before:null});
    expect(new Jobs(dataDatabase(old), () => at).admit('child')).toMatchObject({conversation:'child',state:'queued'});
  });

  it('adds empty review history to a populated schema 26 household', () => {
    const old = household(26);
    old.prepare('INSERT INTO imported_task_sequence (singleton, last_issued) VALUES (1, 2437)').run();
    upgradeDataSchema(old);
    expect(dataSchemaShape(old)).toEqual(dataSchemaShape(fresh()));
    expect(old.prepare('SELECT last_issued FROM imported_task_sequence').get()).toEqual({ last_issued: 2437 });
    expect(old.prepare('SELECT * FROM change_review_rounds').all()).toEqual([]);
  });

  it('keeps existing rows, enforces the new rules on them, and does nothing the second time', () => {
    const old = household(1);
    expect(old.prepare("SELECT name FROM pragma_table_info('members')").all()).not.toContainEqual({ name: 'removed_at' });
    old.prepare("INSERT INTO members (id, role, joined_at) VALUES ('sam', 'owner', ?)").run(at);
    upgradeDataSchema(old, () => '2026-11-16T00:00:00.000Z');
    expect(old.prepare('SELECT id, role, removed_at FROM members').all()).toEqual([{ id: 'sam', role: 'owner', removed_at: null }]);
    expect(() => old.prepare("UPDATE members SET removed_at = 'yesterday'").run()).toThrow();
    const before = everything(old);
    upgradeDataSchema(old);
    expect(everything(old)).toEqual(before);
    expect(old.prepare('SELECT count(*) AS n FROM migrations').get()).toEqual({ n: dataSchemaNumber });
    const made = fresh(); upgradeDataSchema(made);
    expect(made.prepare('SELECT count(*) AS n FROM migrations').get()).toEqual({ n: dataSchemaNumber });
  });

  it('keeps a populated private Comms thread intact when step 13 rebuilds conversations', () => {
    const old = household(12);
    old.exec(`INSERT INTO members (id, role, joined_at) VALUES ('sam', 'member', '${at}');
      INSERT INTO agents (id, about, mark_bg, mark_fg, face_shape, face_eyes) VALUES ('art', '', '', '', 'pebble', 'dot');
      INSERT INTO conversations (id, agent, member, venue, place, label, direct, started_at, last_at, turn_count)
        VALUES ('cv', 'art', 'sam', 'loom', 'th', 'Private', 1, '${at}', '${at}', 1);
      INSERT INTO threads (id, conversation, title, titled_by, pinned, opened_at, last_at, read_seq, working, stop_requested)
        VALUES ('th', 'cv', 'Private', 'member', 1, '${at}', '${at}', 1, 0, 0);
      INSERT INTO turns (conversation, seq, at, kind, from_kind, from_id) VALUES ('cv', 1, '${at}', 'message', 'person', 'sam');
      INSERT INTO messages (thread, seq, at, kind, sender, words, keep_until, client_id)
        VALUES ('th', 1, '${at}', 'message', 'sam', X'0012FFAA00', '2026-11-29T00:00:00.000Z', 'm1')`);
    const privateHistory = () => ['conversations', 'threads', 'messages', 'turns']
      .map(table => old.prepare(`SELECT * FROM ${table}`).all());
    const before = privateHistory();
    upgradeDataSchema(old);
    expect(privateHistory()).toEqual([
      before[0].map(row => ({ ...row as object, handoff_not_before: null })),
      before[1].map(row => ({ ...row as object, source_channel: null })),
      before[2].map(row => ({ ...row as object, archived_step_meta: null, archived_step_words: null, archived_notice: null })),
      before[3],
    ]);
    expect(old.pragma('foreign_key_check')).toEqual([]);
    expect(() => old.prepare("DELETE FROM conversations WHERE id = 'cv'").run()).toThrow('FOREIGN KEY');
  });

  it('backfills ended attempts at step 12, keeping unknown counters absent and queued attempts pending', () => {
    const old = household(11);
    old.exec(`INSERT INTO agents (id, about, mark_bg, mark_fg, face_shape, face_eyes) VALUES ('art', '', '', '', 'pebble', 'dot')`);
    const insert = old.prepare(`INSERT INTO jobs (id, agent, title, state, brief, model, started_by_kind, started_by, house_repository, house_file, house_branch, queued_at, claimed_at, ended_at)
      VALUES (?, 'art', '', ?, '', 'model', 'agent', 'art', '', '', '', ?, ?, ?)`);
    insert.run('ended', 'lost', at, at, '2026-11-15T00:00:00.071Z');
    insert.run('stopped', 'stopped', at, null, at);
    insert.run('queued', 'queued', at, null, null);
    upgradeDataSchema(old);
    expect(old.prepare('SELECT job, source, tokens_in, wall_ms FROM job_usage ORDER BY job').all()).toEqual([
      { job: 'ended', source: 'none', tokens_in: null, wall_ms: 71 },
      { job: 'stopped', source: 'none', tokens_in: null, wall_ms: null },
    ]);
  });

  it('rebuilds conversations in step 6 with every row and everything that points at them kept', () => {
    const old = household(5);
    old.exec(`INSERT INTO agents (id, about, mark_bg, mark_fg, face_shape, face_eyes) VALUES ('art', '', '', '', 'pebble', 'dot');
      INSERT INTO conversations (id, agent, venue, place, label, started_at, last_at, turn_count) VALUES ('room', 'art', 'discord', 'r', 'room', '${at}', '${at}', 1), ('dm', 'art', 'discord', 'd', 'dm', '${at}', '${at}', 1);
      INSERT INTO jobs (id, agent, conversation, title, state, brief, model, started_by_kind, started_by, house_repository, house_file, house_branch, queued_at) VALUES ('job', 'art', 'room', 't', 'running', '', 'm', 'agent', 'art', 'r', 'f', 'b', '${at}');
      UPDATE conversations SET job = 'job' WHERE id = 'room';
      INSERT INTO turns (conversation, seq, at, kind, from_kind) VALUES ('room', 1, '${at}', 'message', 'unknown'), ('dm', 1, '${at}', 'message', 'unknown');
      INSERT INTO members (id, role, joined_at) VALUES ('sam', 'owner', '${at}');
      INSERT INTO secrets (name, description, changed_at, changed_by) VALUES ('s', '', '${at}', 'sam');
      INSERT INTO bridge_connections (id, platform, agent, workspace, bot_user, token_secret, enabled, state, state_at) VALUES ('c', 'discord', 'art', 'w', 'bot', 's', 1, 'connected', '${at}');
      INSERT INTO bridge_incoming (id, connection, channel, is_dm, user, text, posted_at, received_at, state, conversation) VALUES ('m1', 'c', 'd', 1, 'u', 'hi', '${at}', '${at}', 'delivered', 'dm'), ('m2', 'c', 'r', 0, 'u', 'hi', '${at}', '${at}', 'delivered', 'room');
      INSERT INTO bridge_resume (connection, session, sequence, resume_url) VALUES ('c', 'session', 4, 'wss://resume')`);
    upgradeDataSchema(old, () => '2026-11-16T00:00:00.000Z');
    expect(old.prepare('SELECT id, direct, turn_count FROM conversations ORDER BY id').all()).toEqual([{ id: 'dm', direct: 1, turn_count: 1 }, { id: 'room', direct: 0, turn_count: 1 }]);
    expect(old.prepare('SELECT count(*) AS n FROM turns').get()).toEqual({ n: 2 });
    expect(old.prepare('SELECT conversation FROM jobs').get()).toEqual({ conversation: 'room' });
    // A message from before the step has no admission fields; a cursor from before names no credential and is gone.
    expect(old.prepare("SELECT mentions, bot FROM bridge_incoming WHERE id = 'm1'").get()).toEqual({ mentions: null, bot: null });
    expect(old.prepare('SELECT count(*) AS n FROM bridge_resume').get()).toEqual({ n: 0 });
    // Foreign keys are enforced again afterwards, on the rebuilt table and towards it.
    expect(old.pragma('foreign_keys', { simple: true })).toBe(1);
    expect(() => old.prepare("INSERT INTO turns (conversation, seq, at, kind, from_kind) VALUES ('nowhere', 1, ?, 'message', 'unknown')").run(at)).toThrow('FOREIGN KEY');
    expect(() => old.prepare("DELETE FROM conversations WHERE id = 'room'").run()).toThrow('FOREIGN KEY');
  });

  it('rebuilds jobs in step 7 with every row kept, moves loom\'s own lines out of the log tail, and carries each posted reply to its parts', () => {
    const old = household(6); old.function('loom_now', () => at);
    const job = (id: string, state: string, rest = '') => `INSERT INTO jobs (id, agent, conversation, title, state, brief, model, started_by_kind, started_by, house_repository, house_file, house_branch, queued_at${rest ? ', ' + rest.split('=')[0] : ''}) VALUES ('${id}', 'art', ${id === 'waits' ? "'room'" : 'NULL'}, 't', '${state}', '', 'm', 'agent', 'art', 'r', 'f', 'b', '${at}'${rest ? ', ' + rest.split('=')[1] : ''})`;
    old.exec(`INSERT INTO agents (id, about, mark_bg, mark_fg, face_shape, face_eyes) VALUES ('art', '', '', '', 'pebble', 'dot');
      INSERT INTO members (id, role, joined_at) VALUES ('sam', 'owner', '${at}');
      INSERT INTO conversations (id, agent, venue, place, label, started_at, last_at, turn_count) VALUES ('room', 'art', 'discord', 'r', 'room', '${at}', '${at}', 1);
      ${job('waits', 'waiting')}; ${job('ran', 'failed', "log_tail='its own output'")}; ${job('gone', 'lost', "log_tail='Lost while running: its worker stopped reporting'")};
      ${job('never', 'failed', "log_tail='Never started: no machine took it within 24 hours'")}; UPDATE jobs SET exit_code = 31 WHERE id = 'never';
      ${job('again', 'queued', "retry_of='gone'")};
      INSERT INTO job_needs (job, need) VALUES ('waits', 'gpu');
      INSERT INTO tokens (fingerprint, label, kind, member, created_at) VALUES ('fp', 'sam', 'owner', 'sam', '${at}');
      INSERT INTO sessions (id, token, device, via, is_agent, issued_at, seen_at, proved_at) VALUES ('browser', 'fp', 'Chrome', 'link', 0, '${at}', '${at}', '${at}');
      INSERT INTO signin_links (id, token, label, expires_at) VALUES ('link', 'fp', 'sam', '${at}');
      INSERT INTO secrets (name, description, changed_at, changed_by) VALUES ('s', '', '${at}', 'sam');
      INSERT INTO bridge_connections (id, platform, agent, workspace, bot_user, token_secret, enabled, state, state_at) VALUES ('c', 'discord', 'art', 'w', 'bot', 's', 1, 'connected', '${at}');
      INSERT INTO bridge_incoming (id, connection, channel, is_dm, user, text, posted_at, received_at, state, conversation) VALUES ('m', 'c', 'r', 0, 'u', 'hi', '${at}', '${at}', 'delivered', 'room');
      INSERT INTO bridge_sends (id, incoming, connection, channel, text, state, posted_id, created_at) VALUES ('out', 'm', 'c', 'r', 'hello', 'sent', 'posted-1', '${at}'), ('queued', 'm', 'c', 'r', 'later', 'pending', NULL, '${at}')`);
    upgradeDataSchema(old, () => '2026-11-16T00:00:00.000Z');
    // No program ever wrote `waiting`; a row that has it was running. loom's own lines are no runner's output.
    expect(old.prepare('SELECT id, state, log_tail, ended_note, retry_of FROM jobs ORDER BY id').all()).toEqual([
      { id: 'again', state: 'queued', log_tail: null, ended_note: null, retry_of: 'gone' },
      { id: 'gone', state: 'lost', log_tail: null, ended_note: 'Lost while running: its worker stopped reporting', retry_of: null },
      { id: 'never', state: 'failed', log_tail: null, ended_note: 'Never started: no machine took it within 24 hours', retry_of: null },
      { id: 'ran', state: 'failed', log_tail: 'its own output', ended_note: null, retry_of: null },
      { id: 'waits', state: 'running', log_tail: null, ended_note: null, retry_of: null },
    ]);
    expect(() => old.prepare("UPDATE jobs SET state = 'waiting' WHERE id = 'waits'").run()).toThrow('CHECK');
    expect(() => old.prepare("UPDATE jobs SET ended_reason = 'stop' WHERE id = 'ran'").run()).not.toThrow();
    // Still one unended job to a conversation, and everything that points at a job still does.
    expect(() => old.prepare("UPDATE jobs SET conversation = 'room' WHERE id = 'again'").run()).toThrow('UNIQUE');
    expect(() => old.prepare("DELETE FROM jobs WHERE id = 'waits'").run()).toThrow('FOREIGN KEY');
    expect(() => old.prepare("INSERT INTO job_needs (job, need) VALUES ('nowhere', 'gpu')").run()).toThrow('FOREIGN KEY');
    // A reply posted before the step has the one id that was kept, as its first part.
    expect(old.prepare('SELECT send, part, posted_id FROM bridge_send_parts').all()).toEqual([{ send: 'out', part: 0, posted_id: 'posted-1' }]);
    expect(old.prepare("SELECT name FROM pragma_table_info('bridge_sends')").all()).not.toContainEqual({ name: 'posted_id' });
    // A link from before cannot say which browser made it, so it is not kept; the browser is.
    expect(old.prepare('SELECT count(*) AS n FROM signin_links').get()).toEqual({ n: 0 });
    expect(old.prepare('SELECT id, made_by FROM sessions').all()).toEqual([{ id: 'browser', made_by: null }]);
  });

  it('links each kept Slack file to its message in step 8 and removes the receipts that held a sign-in code', () => {
    const old = household(7);
    old.exec(`INSERT INTO agents (id, about, mark_bg, mark_fg, face_shape, face_eyes) VALUES ('art', '', '', '', 'pebble', 'dot');
      INSERT INTO members (id, role, joined_at) VALUES ('sam', 'owner', '${at}');
      INSERT INTO secrets (name, description, changed_at, changed_by) VALUES ('s', '', '${at}', 'sam');
      INSERT INTO bridge_connections (id, platform, agent, workspace, bot_user, token_secret, enabled, state, state_at) VALUES ('c', 'slack', 'art', 'w', 'bot', 's', 1, 'connected', '${at}');
      INSERT INTO bridge_incoming (id, connection, channel, is_dm, user, text, posted_at, received_at, state) VALUES ('m1', 'c', 'r', 0, 'u', 'hi', '${at}', '${at}', 'delivered'), ('m2', 'c', 'r', 0, 'u', 'again', '${at}', '${at}', 'delivered');
      INSERT INTO bridge_files (connection, file, incoming, name, contents, fetched_at) VALUES ('c', 'F1', 'm1', 'a.txt', x'6869', '${at}'), ('c', 'F2', 'm2', 'b.txt', x'6869', '${at}');
      INSERT INTO operation_results (caller, id, operation, input_hash, result, expires_at) VALUES ('worker', 'old', 'runtime.signInCode', 'x', x'7b7d', '2999-01-01T00:00:00.000Z'), ('worker', 'kept', 'runtime.signInDone', 'x', x'7b7d', '2999-01-01T00:00:00.000Z')`);
    upgradeDataSchema(old, () => '2026-11-16T00:00:00.000Z');
    expect(old.prepare('SELECT connection, file, incoming FROM bridge_file_messages ORDER BY file').all()).toEqual([{ connection: 'c', file: 'F1', incoming: 'm1' }, { connection: 'c', file: 'F2', incoming: 'm2' }]);
    expect(old.prepare('SELECT count(*) AS n FROM bridge_files').get()).toEqual({ n: 2 });
    // The same file can now be listed under a second message; a link to a file that is not kept is refused.
    old.prepare("INSERT INTO bridge_file_messages (connection, file, incoming) VALUES ('c', 'F1', 'm2')").run();
    expect(() => old.prepare("INSERT INTO bridge_file_messages (connection, file, incoming) VALUES ('c', 'F9', 'm2')").run()).toThrow('FOREIGN KEY');
    expect(old.prepare('SELECT id FROM operation_results').all()).toEqual([{ id: 'kept' }]);
  });

  it('drops the stale first message of a kept file in step 9, and says who a trigger works for and whose an exit code is only where that is known', () => {
    const old = household(8);
    old.exec(`INSERT INTO agents (id, about, mark_bg, mark_fg, face_shape, face_eyes) VALUES ('art', '', '', '', 'pebble', 'dot');
      INSERT INTO members (id, role, joined_at) VALUES ('sam', 'owner', '${at}'), ('kim', 'member', '${at}');
      INSERT INTO secrets (name, description, changed_at, changed_by) VALUES ('s', '', '${at}', 'sam');
      INSERT INTO bridge_connections (id, platform, agent, workspace, bot_user, token_secret, enabled, state, state_at) VALUES ('c', 'slack', 'art', 'w', 'bot', 's', 1, 'connected', '${at}');
      INSERT INTO bridge_incoming (id, connection, channel, is_dm, user, text, posted_at, received_at, state) VALUES ('m1', 'c', 'd', 1, 'u', '', '${at}', '${at}', 'delivered'), ('m2', 'c', 'r', 0, 'u', 'again', '${at}', '${at}', 'delivered');
      INSERT INTO bridge_files (connection, file, incoming, name, contents, fetched_at) VALUES ('c', 'F1', 'm1', 'a.txt', x'6869', '${at}');
      INSERT INTO bridge_file_messages (connection, file, incoming) VALUES ('c', 'F1', 'm2');
      INSERT INTO triggers (id, owner_kind, owner, source_kind, lifespan, target_kind, to_kind, "to", note, enabled, state, created_at, changed_at) VALUES
        ('kims', 'member', 'kim', 'time', 'once', 'inbox', 'agent', 'art', '', 1, 'standing', '${at}', '${at}'),
        ('sams', 'member', 'sam', 'time', 'once', 'inbox', 'agent', 'art', '', 1, 'standing', '${at}', '${at}'),
        ('own', 'agent', 'art', 'time', 'once', 'inbox', 'agent', 'art', '', 1, 'standing', '${at}', '${at}'),
        ('note', 'member', 'kim', 'time', 'once', 'inbox', 'person', 'kim', '', 1, 'standing', '${at}', '${at}');
      INSERT INTO jobs (id, agent, title, state, brief, model, started_by_kind, started_by, house_repository, house_file, house_branch, exit_code, ended_note, queued_at, claimed_at, ended_at) VALUES
        ('unplaced', 'art', '', 'failed', '', 'm', 'agent', 'art', 'r', 'f', 'b', 31, 'Never started: no machine took it within 6 hours', '${at}', NULL, '${at}'),
        ('ran-31', 'art', '', 'failed', '', 'm', 'agent', 'art', 'r', 'f', 'b', 31, NULL, '${at}', '${at}', '${at}'),
        ('ran-14', 'art', '', 'failed', '', 'm', 'agent', 'art', 'r', 'f', 'b', 14, NULL, '${at}', '${at}', '${at}'),
        ('ran-0', 'art', '', 'done', '', 'm', 'agent', 'art', 'r', 'f', 'b', 0, NULL, '${at}', '${at}', '${at}')`);
    upgradeDataSchema(old, () => '2026-11-16T00:00:00.000Z');
    // The file and its bytes are kept, under the one message that still lists it. The message it was first
    // fetched for, which had stopped listing it, is named nowhere and is not listed again.
    expect(old.prepare("SELECT name FROM pragma_table_info('bridge_files') ORDER BY name").all().map(row => (row as { name: string }).name)).toEqual(['connection', 'contents', 'fetched_at', 'file', 'name']);
    expect(old.prepare('SELECT connection, file, name, hex(contents) AS contents, fetched_at FROM bridge_files').all()).toEqual([{ connection: 'c', file: 'F1', name: 'a.txt', contents: '6869', fetched_at: at }]);
    expect(old.prepare('SELECT incoming FROM bridge_file_messages').all()).toEqual([{ incoming: 'm2' }]);
    // A link still needs a kept file, and a kept file with a link cannot be deleted from under it.
    expect(() => old.prepare("INSERT INTO bridge_file_messages (connection, file, incoming) VALUES ('c', 'F9', 'm2')").run()).toThrow('FOREIGN KEY');
    expect(() => old.prepare("DELETE FROM bridge_files WHERE file = 'F1'").run()).toThrow('FOREIGN KEY');
    // A member's trigger that puts an agent to work is for that member, as its firing read it before. Others are nobody's.
    expect(old.prepare('SELECT id, member FROM triggers ORDER BY id').all()).toEqual([{ id: 'kims', member: 'kim' }, { id: 'note', member: null }, { id: 'own', member: null }, { id: 'sams', member: 'sam' }]);
    expect(() => old.prepare("UPDATE triggers SET member = 'nobody' WHERE id = 'own'").run()).toThrow('FOREIGN KEY');
    // Only the job no machine took is known to be loom's code. A code a machine reported may have been anyone's.
    expect(old.prepare('SELECT id, exit_by FROM jobs ORDER BY id').all()).toEqual([{ id: 'ran-0', exit_by: null }, { id: 'ran-14', exit_by: null }, { id: 'ran-31', exit_by: null }, { id: 'unplaced', exit_by: 'loom' }]);
    expect(() => old.prepare("UPDATE jobs SET exit_by = 'harness' WHERE id = 'ran-14'").run()).toThrow('CHECK');
  });

  it('refuses to upgrade over a record whose member or agent is gone, and changes nothing', () => {
    // Step 6 puts guards on who edited a trigger. Before it nothing stopped that member's row being deleted,
    // and SQLite's own check does not see a kind-and-id reference.
    const old = household(5);
    old.exec(`INSERT INTO members (id, role, joined_at) VALUES ('sam', 'owner', '${at}');
      INSERT INTO triggers (id, owner_kind, source_kind, lifespan, target_kind, target, note, enabled, state, created_at, changed_at) VALUES ('t', 'household', 'time', 'once', 'operation', 'op', '', 1, 'standing', '${at}', '${at}');
      INSERT INTO trigger_edits (trigger, at, by_kind, by, before) VALUES ('t', '${at}', 'member', 'sam', '{}');
      DELETE FROM members WHERE id = 'sam'`);
    const before = everything(old);
    expect(() => upgradeDataSchema(old)).toThrow('trigger_edits.by names a member that is not there');
    expect(everything(old)).toEqual(before);
    expect(old.prepare('SELECT max(number) AS n FROM migrations').get()).toEqual({ n: 5 });
    // Put right, the same database upgrades.
    old.prepare("INSERT INTO members (id, role, joined_at) VALUES ('sam', 'owner', ?)").run(at);
    upgradeDataSchema(old);
    expect(old.prepare('SELECT max(number) AS n FROM migrations').get()).toEqual({ n: dataSchemaNumber });
  });

  it('adds the time a project was retired in step 10, empty on every project there is, and touches no row', () => {
    const old = household(9);
    old.exec(`INSERT INTO agents (id, about, mark_bg, mark_fg, face_shape, face_eyes) VALUES ('art', '', '', '', 'pebble', 'dot');
      INSERT INTO members (id, role, joined_at) VALUES ('sam', 'owner', '${at}');
      INSERT INTO projects (id, name, removed_at) VALUES ('pond', 'Pond', NULL), ('shut', 'Shut', '${at}');
      INSERT INTO project_members (project, member) VALUES ('pond', 'sam');
      INSERT INTO project_agents (project, agent) VALUES ('pond', 'art');
      INSERT INTO tasks (id, title, owner_kind, project, status, assignee_kind, assignee, created_by_kind, created_by, created_at, changed_at) VALUES ('t-1', 'Pump', 'household', 'pond', 'in_progress', 'agent', 'art', 'member', 'sam', '${at}', '${at}')`);
    // Every table there is, projects first, so a step that touched any other row is seen. The schema number's own marks are the step's to add.
    const names = (old.prepare("SELECT name FROM sqlite_schema WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name NOT IN ('projects', 'migrations') ORDER BY name").all() as { name: string }[]).map(row => row.name);
    expect(names.length).toBeGreaterThan(80);
    const rows = () => ['projects', ...names].map(table => old.prepare(`SELECT * FROM "${table}" ORDER BY 1`).all());
    const before = rows();
    expect(old.prepare("SELECT name FROM pragma_table_info('projects')").all()).not.toContainEqual({ name: 'retired_at' });
    upgradeDataSchema(old, () => '2026-11-18T00:00:00.000Z');
    // Existing projects gain neither a goal nor a retirement date.
    expect(old.prepare("SELECT name FROM pragma_table_info('projects') ORDER BY name").all().map(row => (row as { name: string }).name)).toEqual(['goal', 'id', 'name', 'removed_at', 'retired_at']);
    expect(old.prepare('SELECT id, name, removed_at, retired_at FROM projects ORDER BY id').all()).toEqual([{ id: 'pond', name: 'Pond', removed_at: null, retired_at: null }, { id: 'shut', name: 'Shut', removed_at: at, retired_at: null }]);
    // Every row that was there is as it was: the projects without the new column, and what hangs off them whole.
    const after = rows();
    expect(after[0].map(row => { const { retired_at, goal, ...rest } = row as Record<string, unknown>; expect([retired_at,goal]).toEqual([null,null]); return rest; })).toEqual(before[0]);
    expect(after.slice(1)).toEqual(before.slice(1));
    // It takes a UTC time or nothing, like removed_at; a project can be both retired and removed.
    expect(() => old.prepare("UPDATE projects SET retired_at = 'yesterday' WHERE id = 'pond'").run()).toThrow('CHECK');
    old.prepare("UPDATE projects SET retired_at = ? WHERE id IN ('pond', 'shut')").run(at);
    old.prepare("UPDATE projects SET retired_at = NULL WHERE id = 'pond'").run();
    expect(old.prepare('SELECT id, retired_at FROM projects ORDER BY id').all()).toEqual([{ id: 'pond', retired_at: null }, { id: 'shut', retired_at: at }]);
    expect(recogniseDataSchema(old)).toBe(dataSchemaNumber);
  });

  it('adds step 11\'s columns and tables, all empty, rebuilds bridge_sends with every row in every state carried across, and changes no row that was there', () => {
    const old = household(10);
    old.exec(`INSERT INTO agents (id, about, mark_bg, mark_fg, face_shape, face_eyes) VALUES ('art', '', '', '', 'pebble', 'dot');
      INSERT INTO members (id, role, joined_at) VALUES ('sam', 'owner', '${at}');
      INSERT INTO secrets (name, description, changed_at, changed_by) VALUES ('bot', '', '${at}', 'sam');
      INSERT INTO bridge_connections (id, platform, agent, workspace, bot_user, token_secret, enabled, state, state_at) VALUES ('c', 'discord', 'art', 'guild', 'bot', 'bot', 1, 'connected', '${at}');
      INSERT INTO bridge_channels (platform, workspace, channel, answers, bots_may_talk) VALUES ('discord', 'guild', 'pond', 'art', 0), ('discord', 'guild', 'general', 'art', 1);
      INSERT INTO conversations (id, agent, venue, place, label, direct, started_at, last_at, turn_count) VALUES ('cv-1', 'art', 'discord', '["guild","pond",null]', 'pond', 0, '${at}', '${at}', 0);
      INSERT INTO bridge_incoming (id, connection, channel, is_dm, user, text, posted_at, received_at, delivered_at, state, conversation) VALUES ('bi:1', 'c', 'pond', 0, 'u', 'Hello', '${at}', '${at}', '${at}', 'delivered', 'cv-1');
      INSERT INTO bridge_sends (id, incoming, connection, channel, thread, text, state, created_at) VALUES ('s-1', 'bi:1', 'c', 'pond', NULL, 'Hi', 'sent', '${at}'),
        ('s-2', 'bi:1', 'c', 'pond', 'th', 'Two', 'pending', '${at}'), ('s-3', 'bi:1', 'c', 'pond', NULL, 'Three', 'held', '${at}'), ('s-4', 'bi:1', 'c', 'pond', NULL, 'Four', 'sending', '${at}'),
        ('s-5', 'bi:1', 'c', 'pond', 'th', 'Five', 'uncertain', '${at}'), ('s-6', 'bi:1', 'c', 'pond', NULL, 'Six', 'dismissed', '${at}');
      INSERT INTO bridge_send_parts (send, part, posted_id) VALUES ('s-1', 0, 'm-1'), ('s-5', 0, 'm-5')`);
    // Every table there is, the changed one first, so a step that touched any other row is seen.
    const names = (old.prepare("SELECT name FROM sqlite_schema WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name NOT IN ('bridge_channels', 'migrations') ORDER BY name").all() as { name: string }[]).map(row => row.name);
    expect(names.length).toBeGreaterThan(80);
    const rows = () => [old.prepare('SELECT * FROM bridge_channels ORDER BY channel').all(), ...names.map(table => old.prepare(`SELECT * FROM "${table}" ORDER BY 1`).all())];
    const before = rows();
    expect(names).not.toContain('bridge_send_files'); expect(names).not.toContain('conversation_sessions');
    upgradeDataSchema(old, () => '2026-11-18T00:00:00.000Z');
    // The one new column, empty: no channel gains a brief by upgrading.
    expect(old.prepare('SELECT channel, answers, bots_may_talk, brief FROM bridge_channels ORDER BY channel').all()).toEqual([
      { channel: 'general', answers: 'art', bots_may_talk: 1, brief: null }, { channel: 'pond', answers: 'art', bots_may_talk: 0, brief: null }]);
    const after = rows();
    // Every row of every table says what it said, once the columns the step added, all empty, are set aside.
    const added = ['handoff_not_before', 'brief', 'reports_to', 'conversation', 'asked_by_kind', 'asked_by', 'asked_at', 'on_word_kind', 'on_word', 'chain', 'chain_started_at'];
    const was = before.map(table => new Set(table.flatMap(row => Object.keys(row as object))));
    const without = after.map((table, index) => table.map(row => Object.fromEntries(Object.entries(row as Record<string, unknown>).filter(([name, value]) => was[index].has(name) || !(added.includes(name) && value === null)))));
    expect(without).toEqual(before);
    // The rebuilt table: six rows, one in each state, each as it was, none with a conversation, and what hangs off it still does.
    expect(old.prepare('SELECT id, incoming, thread, text, state, conversation FROM bridge_sends ORDER BY id').all()).toEqual([
      { id: 's-1', incoming: 'bi:1', thread: null, text: 'Hi', state: 'sent', conversation: null }, { id: 's-2', incoming: 'bi:1', thread: 'th', text: 'Two', state: 'pending', conversation: null },
      { id: 's-3', incoming: 'bi:1', thread: null, text: 'Three', state: 'held', conversation: null }, { id: 's-4', incoming: 'bi:1', thread: null, text: 'Four', state: 'sending', conversation: null },
      { id: 's-5', incoming: 'bi:1', thread: 'th', text: 'Five', state: 'uncertain', conversation: null }, { id: 's-6', incoming: 'bi:1', thread: null, text: 'Six', state: 'dismissed', conversation: null }]);
    expect(old.pragma('foreign_key_check')).toEqual([]);
    // In the order they were queued: what was said is read back in that order (bridge-history.ts).
    expect((old.prepare('SELECT id FROM bridge_sends ORDER BY rowid').all() as { id: string }[]).map(row => row.id)).toEqual(['s-1', 's-2', 's-3', 's-4', 's-5', 's-6']);
    // A post that answers no message needs its conversation; one with neither is refused.
    old.prepare("INSERT INTO bridge_sends (id, incoming, connection, channel, conversation, text, state, created_at) VALUES ('s-7', NULL, 'c', 'pond', 'cv-1', 'Seven', 'held', ?)").run(at);
    expect(() => old.prepare("INSERT INTO bridge_sends (id, incoming, connection, channel, text, state, created_at) VALUES ('s-8', NULL, 'c', 'pond', 'Eight', 'held', ?)").run(at)).toThrow('CHECK');
    old.prepare("DELETE FROM bridge_sends WHERE id = 's-7'").run();
    expect(() => old.prepare("INSERT INTO bridge_send_files (send, position, name, contents) VALUES ('none', 0, 'a', x'00')").run()).toThrow('FOREIGN');
    // The two new tables, empty, keyed as stated and tied to what they hang off.
    expect(old.prepare('SELECT count(*) AS n FROM bridge_send_jobs').get()).toEqual({ n: 0 });
    expect(old.prepare('SELECT count(*) AS n FROM bridge_send_files').get()).toEqual({ n: 0 });
    expect(old.prepare('SELECT count(*) AS n FROM conversation_sessions').get()).toEqual({ n: 0 });
    old.prepare("INSERT INTO bridge_send_files (send, position, name, contents) VALUES ('s-1', 0, 'plot.png', x'00ff')").run();
    expect(() => old.prepare("INSERT INTO bridge_send_files (send, position, name, contents) VALUES ('s-1', 0, 'again.png', x'00')").run()).toThrow('UNIQUE');
    expect(() => old.prepare("INSERT INTO bridge_send_files (send, position, name, contents) VALUES ('no-such-send', 0, 'x', x'00')").run()).toThrow('FOREIGN KEY');
    old.prepare("INSERT INTO conversation_sessions (conversation, harness, session, files, bytes, started_at) VALUES ('cv-1', 'claude', 'abc', x'00', 1, ?)").run(at);
    // One session for a conversation and harness; another harness has its own.
    expect(() => old.prepare("INSERT INTO conversation_sessions (conversation, harness, session, files, bytes, started_at) VALUES ('cv-1', 'claude', 'def', x'00', 1, ?)").run(at)).toThrow('UNIQUE');
    old.prepare("INSERT INTO conversation_sessions (conversation, harness, session, files, bytes, started_at) VALUES ('cv-1', 'codex', 'def', x'00', 1, ?)").run(at);
    expect(() => old.prepare("INSERT INTO conversation_sessions (conversation, harness, session, files, bytes, started_at) VALUES ('cv-1', 'agy', 'x', x'00', 1, 'yesterday')").run()).toThrow('CHECK');
    expect(() => old.prepare("INSERT INTO conversation_sessions (conversation, harness, session, files, bytes, started_at) VALUES ('cv-none', 'claude', 'x', x'00', 1, ?)").run(at)).toThrow('FOREIGN KEY');
    old.prepare("UPDATE bridge_channels SET brief = 'onterris' WHERE channel = 'pond'").run();
    expect(recogniseDataSchema(old)).toBe(dataSchemaNumber);
  });

  it('adds placement fields to a schema 13 household without inventing historical decisions', () => {
    const old = household(13);
    old.prepare("INSERT INTO agents (id, about, mark_bg, mark_fg, face_shape, face_eyes) VALUES ('art','','','','pebble','dot')").run();
    old.prepare("INSERT INTO agent_run_settings (agent,house_repository,house_file,house_branch,nested_containers,gpu) VALUES ('art','repo','','main',0,1)").run();
    old.prepare("INSERT INTO jobs (id,agent,title,state,brief,model,started_by_kind,started_by,house_repository,house_file,house_branch,queued_at) VALUES ('old','art','old job','queued','','m','agent','art','repo','','main',?)").run(at);
    old.prepare("INSERT INTO job_needs VALUES ('old','gpu')").run();
    upgradeDataSchema(old, () => at);
    expect(old.prepare('SELECT id, state, prefers, placement_decision FROM jobs').get()).toEqual({ id: 'old', state: 'queued', prefers: null, placement_decision: null });
    expect(old.prepare('SELECT gpu, prefers FROM agent_run_settings').get()).toEqual({ gpu: 1, prefers: null });
    expect(old.prepare('SELECT need FROM job_needs').get()).toEqual({ need: 'gpu' });
    for (const [table, fields] of Object.entries({ triggers: ['needs', 'prefers'], jobs: ['prefers', 'placement_decision'], agent_run_settings: ['prefers'], boxes: ['slots'] })) {
      const columns = old.prepare(`SELECT name, dflt_value FROM pragma_table_info(?)`).all(table);
      for (const name of fields) expect(columns).toContainEqual({ name, dflt_value: null });
    }
  });

  it('upgrades existing time schedules and preserves named usage counters and kit grants from schema 15', () => {
    const old = household(15);
    const usageSql = (old.prepare("SELECT sql FROM sqlite_schema WHERE name='job_usage'").get() as { sql: string }).sql;
    const swapped = usageSql.replace('`tokens_in` integer', '`was_in` integer').replace('`tokens_out` integer', '`tokens_in` integer').replace('`was_in` integer', '`tokens_out` integer');
    expect(swapped).not.toBe(usageSql);
    old.exec('DROP TABLE job_usage');
    old.exec(swapped);
    old.prepare("INSERT INTO agents (id,about,mark_bg,mark_fg,face_shape,face_eyes) VALUES ('art','','','','pebble','dot')").run();
    old.exec("INSERT INTO agent_kits (agent,kit,tools) VALUES ('art','notes','[]')");
    old.exec("INSERT INTO projects (id,name) VALUES ('pond','Pond')");
    old.exec("INSERT INTO agent_kit_projects (agent,kit,project) VALUES ('art','notes','pond')");
    old.prepare("INSERT INTO jobs (id,agent,title,state,brief,model,started_by_kind,started_by,house_repository,house_file,house_branch,queued_at) VALUES ('old','art','old job','done','','m','agent','art','repo','','main',?)").run(at);
    old.prepare("INSERT INTO job_usage (job,source,tokens_in,tokens_out,model_calls) VALUES ('old','report',8,19,2)").run();
    old.prepare("INSERT INTO triggers (id,owner_kind,owner,source_kind,times,lifespan,target_kind,to_kind,[to],note,enabled,state,created_at,changed_at) VALUES ('old','agent','art','time','15:00','until-stopped','inbox','agent','art','look',1,'standing',?,?)").run(at,at);
    upgradeDataSchema(old, () => at);
    expect(old.prepare('SELECT agent,kit,project FROM agent_kit_projects').all()).toEqual([{agent:'art',kit:'notes',project:'pond'}]);
    expect(old.prepare('SELECT tokens_in,tokens_out,model_calls FROM job_usage').get()).toEqual({tokens_in:8,tokens_out:19,model_calls:2});
    expect(old.prepare('SELECT times,enabled,program,program_state FROM triggers').get()).toEqual({times:'15:00',enabled:1,program:null,program_state:null});
    expect(old.prepare('SELECT * FROM program_firings').all()).toEqual([]);
  });

  it('refuses a database from a newer program', () => {
    const made = fresh();
    made.prepare('INSERT INTO migrations (number, applied_at) VALUES (?, ?)').run(dataSchemaNumber + 1, at);
    expect(() => upgradeDataSchema(made)).toThrow('newer program');
  });

  // Each of these carries a `migrations` table with a believable number, which is all the old check asked for.
  it.each<[string, (client: Database.Database) => void]>([
    ['a foreign database that happens to have a migrations table', client => {
      client.exec("CREATE TABLE migrations (number integer PRIMARY KEY, applied_at text); INSERT INTO migrations VALUES (1, 'then'); CREATE TABLE members (id text PRIMARY KEY, precious text); CREATE TABLE triggers (id text)");
    }],
    ['an interim household with a table this program never made', client => {
      client.exec(shipped(1)); client.prepare('INSERT INTO migrations VALUES (1, ?)').run(at); client.exec('CREATE TABLE interim_notes (words text)');
    }],
    ['a household whose column was altered by hand', client => {
      client.exec(shipped(2).replace('`role` text NOT NULL', '`role` text')); for (const n of [1, 2]) client.prepare('INSERT INTO migrations VALUES (?, ?)').run(n, at);
    }],
    ['a household that lost a CHECK', client => {
      client.exec(shipped(4).replace(/\tCONSTRAINT "members_role_choice" CHECK\([^\n]*\n/, '').replace(/,\n\);/g, '\n);')); for (const n of [1, 2, 3, 4]) client.prepare('INSERT INTO migrations VALUES (?, ?)').run(n, at);
    }],
    ['a household whose foreign key acts differently', client => {
      client.exec(shipped(3).replace('REFERENCES `triggers`(`id`) ON UPDATE no action ON DELETE no action', 'REFERENCES `triggers`(`id`) ON UPDATE no action ON DELETE cascade')); for (const n of [1, 2, 3]) client.prepare('INSERT INTO migrations VALUES (?, ?)').run(n, at);
    }],
    ['a household marked with a number it skipped to', client => {
      client.exec(shipped(1)); for (const n of [1, 3]) client.prepare('INSERT INTO migrations VALUES (?, ?)').run(n, at);
    }],
    ['a household already at this number with a dropped index', client => {
      createDataSchema(client, () => at); client.exec('DROP INDEX `trigger_edits_trigger_idx`');
    }],
  ])('refuses %s and changes nothing in it', (_, build) => {
    const client = open(); build(client);
    const before = everything(client), marks = client.prepare('SELECT * FROM migrations ORDER BY number').all();
    expect(() => recogniseDataSchema(client)).toThrow('separate move');
    expect(() => upgradeDataSchema(client)).toThrow('separate move');
    expect(everything(client)).toEqual(before);
    expect(client.prepare('SELECT * FROM migrations ORDER BY number').all()).toEqual(marks);
  });

  // Steps 6 and 7 rebuild or drop these tables, so a change made to one by hand is gone from the rehearsed
  // result. Only the database as it is, held against the pinned shape of its number, shows it.
  it.each<[string, number, string]>([
    ['an extra column on jobs, which step 7 rebuilds', 6, 'ALTER TABLE jobs ADD COLUMN precious text'],
    ['an extra column on conversations, which step 6 rebuilds', 5, 'ALTER TABLE conversations ADD COLUMN precious text'],
    ['an extra index on jobs', 6, 'CREATE INDEX jobs_by_hand ON jobs (title)'],
    ['an extra column on a table step 6 drops', 5, 'ALTER TABLE outside_effects ADD COLUMN precious text'],
    ['an extra column on a table step 6 drops and makes again', 4, 'ALTER TABLE bridge_resume ADD COLUMN precious text'],
    ['a trigger on a table step 7 rebuilds', 3, "CREATE TRIGGER jobs_by_hand BEFORE DELETE ON jobs BEGIN SELECT RAISE(ABORT, 'kept'); END"],
  ])('refuses an older household with %s, before any step, and changes nothing in it', (_, number, alter) => {
    const old = household(number); old.exec(alter);
    const before = everything(old), marks = old.prepare('SELECT * FROM migrations ORDER BY number').all();
    expect(() => recogniseDataSchema(old)).toThrow('separate move');
    expect(() => upgradeDataSchema(old)).toThrow('separate move');
    expect(everything(old)).toEqual(before);
    expect(old.prepare('SELECT * FROM migrations ORDER BY number').all()).toEqual(marks);
  });

  // Shipped shapes are immutable. Read each expected shape once across installation origins.
  const expectedShapes = new Map<number, unknown[]>();
  function expectedShape(number: number) {
    const cached = expectedShapes.get(number);
    if (cached) return cached;
    const pinned = open();
    pinned.exec(shipped(number));
    const shape = dataSchemaShape(pinned);
    expectedShapes.set(number, shape);
    return shape;
  }

  it.each(numbers.slice(0, -1))('upgrades a household installed at schema %i through every later pinned shape', from => {
    // Keep the origin's actual DDL through every step, including differences the shape ignores.
    const old = household(from);
    old.pragma('foreign_keys = OFF');
    for (let to = from + 1; to <= dataSchemaNumber; to++) {
      applyUpgrades(old, to - 1, () => at, to);
      expect(dataSchemaShape(old), `installed at ${from}, upgraded to ${to}`).toEqual(expectedShape(to));
      if (to < dataSchemaNumber) expect(recogniseDataSchema(old)).toBe(to);
    }
  });

  it('recognises a readable household without opening it for writing', () => {
    const old = household(2), before = everything(old);
    old.pragma('query_only = ON');
    expect(recogniseDataSchema(old)).toBe(2);
    expect(everything(old)).toEqual(before);
  });
});

it('upgrades a populated schema 14 household without assigning a kit to any existing member',()=>{
  const old=household(14);
  old.prepare("INSERT INTO projects (id,name) VALUES ('pond','Pond')").run();
  old.prepare("INSERT INTO members (id,role,joined_at) VALUES ('sam','member',?)").run(at);
  old.prepare("INSERT INTO project_members (project,member) VALUES ('pond','sam')").run();
  upgradeDataSchema(old,()=>at);
  for(const table of ['agent_kits','agent_kit_projects','agent_kit_members','agent_kit_outside_people','project_outside_people','kit_uses']){
    expect(old.prepare('SELECT count(*) AS n FROM '+table).get()).toEqual({n:0});
  }
  expect(old.prepare('SELECT project,member FROM project_members').all()).toEqual([{project:'pond',member:'sam'}]);
  expect(old.pragma('foreign_key_check')).toEqual([]);
});

it('starts upgraded machines without inspection grants or diagnostic history',()=>{
 const db=household(16);
 db.prepare("insert into members(id,role,joined_at) values('sam','owner',?)").run(at);
 db.prepare("insert into boxes(id,name,owner,same_machine_as_loom,hosts_any,report_only,always_on,enrolled_at) values('legacy','Legacy','sam',0,1,0,1,?)").run(at);
 upgradeDataSchema(db);
 expect(db.prepare('select id,readers,hosts_any from boxes').all()).toEqual([{id:'legacy',readers:null,hosts_any:1}]);
 expect(db.prepare('select * from machine_reads').all()).toEqual([]);
});

it('starts upgraded households with no sign-in records',()=>{
 const db=household(17);upgradeDataSchema(db);
 expect(db.prepare('select * from model_account_logins').all()).toEqual([]);
});

it('adds the maker of a terminal binding as a column nobody is written into, so bindings from before gain no new reach',()=>{
 const db=household(18);upgradeDataSchema(db);
 expect(db.prepare('select fingerprint, machine, member, issued_by from terminal_credentials').all()).toEqual([]);
 const column=db.prepare("select \"notnull\" as required, dflt_value as fallback from pragma_table_info('terminal_credentials') where name='issued_by'").get();
 expect(column).toEqual({required:0,fallback:null});
});

it('starts upgraded households with no machine readings and the default lines for them',()=>{
 const db=household(19);
 db.prepare("insert into members(id,role,joined_at) values('sam','owner',?)").run(at);
 db.prepare("insert into boxes(id,name,owner,same_machine_as_loom,hosts_any,report_only,always_on,enrolled_at) values('legacy','Legacy','sam',1,1,0,1,?)").run(at);
 upgradeDataSchema(db);
 expect(db.prepare('select * from box_readings').all()).toEqual([]);
 expect(db.prepare('select * from box_alert_settings').all()).toEqual([{singleton:1,disk_percent:85,disk_urgent_percent:95,disk_free_mib:5120,memory_free_mib:512}]);
 db.prepare("insert into box_readings(box,kind,thing,generation,used_percent,size_mib,free_mib,level,read_at) values('legacy','disk','/','first',71,204800,59392,'ok',?)").run(at);
 expect(db.prepare('select unknown_since, stale from box_readings').get()).toEqual({unknown_since:null,stale:0});
 // A line that could never clear, and an urgent line not over the other, are refused by the table itself.
 for (const column of ['disk_free_mib', 'memory_free_mib']) {
   const update = db.prepare(`update box_alert_settings set ${column}=?`);
   for (const valid of [0, 1_000_000_000]) expect(update.run(valid).changes).toBe(1);
   for (const invalid of [-1, 0.5, 1_000_000_001, 2_147_483_648]) {
     expect(() => update.run(invalid)).toThrow(/box_alert_settings_.*_range/);
   }
 }
 expect(()=>db.prepare('update box_alert_settings set disk_percent=3').run()).toThrow(/box_alert_settings_disk_percent_range/);
 expect(()=>db.prepare('update box_alert_settings set disk_urgent_percent=85').run()).toThrow(/box_alert_settings_disk_urgent_percent_range/);
 expect(()=>db.prepare("insert into box_readings(box,kind,thing,generation,level,read_at) values('legacy','load','','first','ok',?)").run(at)).toThrow(/box_readings_kind/);
 expect(()=>db.prepare("insert into box_readings(box,kind,thing,generation,level,read_at) values('legacy','memory','','first','worrying',?)").run(at)).toThrow(/box_readings_level/);
 expect(()=>db.prepare("insert into box_readings(box,kind,thing,generation,level,read_at) values('nobody','memory','','first','ok',?)").run(at)).toThrow(/FOREIGN KEY/);
});
