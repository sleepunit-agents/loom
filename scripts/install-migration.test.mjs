import {mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync} from 'node:fs';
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
    // Lose the transaction after it has inserted the card. A dangling receipt from
    // the old installer must not make the approved retry depend on a nonexistent row.
    writeFileSync(join(dir,'migration-install-card.json'), JSON.stringify({id:'a-rolled-back'}));
    client.exec("CREATE TRIGGER abort_request BEFORE INSERT ON approval_record BEGIN SELECT RAISE(ABORT,'injected rollback'); END");
    await expect(gate.authorize(input)).rejects.toThrow('injected rollback');
    expect(client.prepare('SELECT count(*) FROM approvals').pluck().get()).toBe(0);
    client.exec('DROP TRIGGER abort_request');
    expect(await gate.authorize(input)).toBe('pending');
    rmSync(join(dir,'migration-install-card.json'));
    expect(await gate.authorize(input)).toBe('pending');
    const cards = approvalService(dataDatabase(client));
    const [card] = cards.list();
    expect(cards.list()).toHaveLength(1);
    expect(JSON.parse(card.details).rehearsal).toEqual(evidence);
    cards.allow(card.id, 'alex');
    await expect(gate.authorize({...input,target:'c'.repeat(40)})).rejects.toThrow();
    expect(await gate.authorize(input)).toBe('allowed');
    expect(await gate.authorize(input)).toBe('denied');
    expect(cards.list()).toHaveLength(1);

    // Recovery can only invite the owner to review. Neither answer executes a restore.
    expect(gate.failed(input)).toBe('pending');
    const recovery=cards.list().find(row=>row.target.includes('migration-recovery'));
    cards.allow(recovery.id,'alex',undefined,undefined,true);
    expect(gate.failed(input)).toBe('denied');
    cards.deny(recovery.id,'alex');
    expect(gate.failed(input)).toBe('denied');
    expect(cards.list()).toHaveLength(2);
    // Exercise a real owner Allow on a separate exact recovery rehearsal.
    const secondDir=join(dir,'second');
    mkdirSync(secondDir);
    const second=createMigrationPorts({databasePath,evidenceDirectory:secondDir,conversation:'cv-test',member:'alex',agent:'fern'});
    const next='c'.repeat(40);
    const secondEvidence=await second.rehearse({target:next,before,checkout:resolve('.')});
    const secondInput={target:next,before,evidence:secondEvidence};
    expect(await second.authorize(secondInput)).toBe('pending');
    const denied=cards.list().find(row=>row.target.includes('migration-install:'+next));
    cards.deny(denied.id,'alex');
    expect(await second.authorize(secondInput)).toBe('denied');
    expect(gate.failed(input)).toBe('denied');
    expect(second.failed(secondInput)).toBe('pending');
    const human=cards.list().find(row=>row.target.includes('migration-recovery:'+next));
    cards.allow(human.id,'alex');
    expect(second.failed(secondInput)).toBe('allowed');
    expect(cards.list()).toHaveLength(4);
  } finally { client.close(); rmSync(dir,{recursive:true,force:true}); }
});
