import {mkdtempSync, readFileSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join, resolve} from 'node:path';
import {expect, it} from 'vitest';
import Database from 'better-sqlite3';
import {createMigrationPorts} from './install-migration.mjs';
import {dataSchemaNumber, dataDatabase} from '../dist/core/data/database.js';
import {approvalService} from '../dist/apps/approvals.js';

it('rehearses and restores the populated copy, then spends the exact owner answer once', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'loom-rehearsal-'));
  const databasePath = join(dir, 'source.db');
  const from = dataSchemaNumber - 1;
  const client = new Database(databasePath);
  try {
    client.exec(readFileSync(resolve('src/core/data/shipped-shapes/'+from+'.sql'), 'utf8'));
    const now = new Date().toISOString();
    for (let i = 1; i <= from; i++) client.prepare('INSERT INTO migrations VALUES (?,?)').run(i, now);
    client.prepare("INSERT INTO members(id,role,joined_at) VALUES ('alex','owner',?)").run(now);
    client.exec("INSERT INTO agents(id,about,mark_bg,mark_fg,face_shape,face_eyes) VALUES ('fern','test','green','white','drop','dot')");
    client.prepare("INSERT INTO conversations(id,agent,member,venue,place,label,started_at,last_at,turn_count) VALUES ('cv-test','fern','alex','loom','test','Test',?,?,0)").run(now, now);
    const gate = createMigrationPorts({databasePath, evidenceDirectory: dir, conversation:'cv-test', member:'alex', agent:'fern'});
    const target = 'b'.repeat(40);
    const before = {household:'a'.repeat(40), one:'a'.repeat(40), schema:from};
    const evidence = await gate.rehearse({target, before, checkout:resolve('.')});
    expect(evidence).toMatchObject({from,to:dataSchemaNumber,before:{rows:{members:1}},after:{integrity:['ok'],foreignKeys:0,rows:{members:1}},rollback:{tested:true}});
    expect(client.prepare('SELECT MAX(number) FROM migrations').pluck().get()).toBe(from);
    expect(await gate.rehearse({target,before,checkout:'missing'})).toEqual(evidence);
    const input = {target,before,evidence};
    expect(await gate.authorize(input)).toBe('pending');
    expect(await gate.authorize(input)).toBe('pending');
    const cards = approvalService(dataDatabase(client));
    const [card] = cards.list();
    expect(cards.list()).toHaveLength(1);
    expect(JSON.parse(card.details).rehearsal).toEqual(evidence);
    cards.allow(card.id, 'alex');
    await expect(gate.authorize({...input,target:'c'.repeat(40)})).rejects.toThrow();
    expect(await gate.authorize(input)).toBe('allowed');
    expect(await gate.authorize(input)).toBe('denied');
  } finally { client.close(); rmSync(dir,{recursive:true,force:true}); }
});
