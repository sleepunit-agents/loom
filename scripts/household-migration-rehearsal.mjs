import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {copyFileSync, createReadStream, mkdtempSync, rmSync, openSync, closeSync, fsyncSync, renameSync, writeFileSync} from 'node:fs';
import {dirname, join} from 'node:path';
import {fileURLToPath, pathToFileURL} from 'node:url';
import Database from 'better-sqlite3';
import {dataSchemaNumber, recogniseDataSchema, upgradeDataSchema} from '../dist/core/data/database.js';

export async function checksum(file) {
  const hash = createHash('sha256');
  for await (const bytes of createReadStream(file)) hash.update(bytes);
  return hash.digest('hex');
}

function inspect(file) {
  const db = new Database(file, {readonly: true, fileMustExist: true});
  try {
    const schema = recogniseDataSchema(db);
    const integrity = db.pragma('integrity_check').map(row => row.integrity_check);
    const foreignKeys = db.pragma('foreign_key_check').length;
    assert.deepEqual(integrity, ['ok'], 'Database failed integrity check');
    assert.equal(foreignKeys, 0, 'Database failed foreign key check');
    const tables = db.prepare("SELECT name FROM sqlite_schema WHERE type='table' AND name NOT GLOB 'sqlite_*' ORDER BY name").pluck().all();
    const rows = Object.fromEntries(tables.map(name => [name, db.prepare('SELECT COUNT(*) FROM "' + name.replaceAll('"','""') + '"').pluck().get()]));
    return {schema, integrity, foreignKeys, rows};
  } finally { db.close(); }
}

// Keep the private, consistent pre-upgrade image for the owner's rollback decision.
// Only the disposable trial file is replaced; live restoration is a separate owner action.
export async function rehearseMigration(databasePath, evidenceDirectory) {
  const dir = mkdtempSync(join(evidenceDirectory, 'migration-'));
  const snapshot = join(dir, 'rollback.sqlite');
  const trial = join(dir, 'trial.sqlite');
  try {
    const source = new Database(databasePath, {readonly: true, fileMustExist: true});
    try { source.prepare('VACUUM INTO ?').run(snapshot); } finally { source.close(); }
    const before = inspect(snapshot);
    const sha256 = await checksum(snapshot);
    copyFileSync(snapshot, trial);
    const db = new Database(trial, {fileMustExist: true});
    let elapsedMs;
    try {
      const start = performance.now();
      upgradeDataSchema(db);
      elapsedMs = Math.ceil(performance.now() - start);
    } finally { db.close(); }
    const after = inspect(trial);
    assert.equal(after.schema, dataSchemaNumber);
    // Discard all sidecars of the closed trial before restoring the image.
    for (const suffix of ['-wal','-shm','-journal']) rmSync(trial + suffix, {force: true});
    copyFileSync(snapshot, trial);
    assert.equal(await checksum(trial), sha256);
    assert.deepEqual(inspect(trial), before, 'Rollback did not restore the original database');
    for (const suffix of ['', '-wal','-shm','-journal']) rmSync(trial + suffix, {force: true});
    return {from: before.schema, to: after.schema, elapsedMs, before, after, rollback: {tested: true, snapshot, sha256}};
  } catch (error) {
    rmSync(dir, {recursive: true, force: true});
    throw error;
  }
}

// The household services are stopped. BEGIN IMMEDIATE in upgradeDataSchema
// also excludes any independent writer through both the proof and live commit.
function syncPath(path) {
  const fd = openSync(path,'r');
  try { fsyncSync(fd); } finally { closeSync(fd); }
}
export function applyRehearsedMigration(source, directory, from, to) {
  assert.equal(to, dataSchemaNumber);
  const client = new Database(source, {fileMustExist: true});
  try {
    upgradeDataSchema(client, undefined, current => {
      assert.equal(current, from);
      assert.ok(current < to);
      const result = execFileSync(process.execPath, [fileURLToPath(import.meta.url), source, directory], {encoding:'utf8'});
      const evidence = JSON.parse(result);
      assert.equal(evidence.from, current);
      assert.equal(evidence.to, to);
      assert.ok(evidence.rollback.tested);
      // Publish proof before committing. A process loss can never leave a
      // committed upgrade with only the image from before the owner answered.
      syncPath(evidence.rollback.snapshot);
      syncPath(dirname(evidence.rollback.snapshot));
      const path = join(directory, 'migration-final-recovery.json');
      writeFileSync(path+'.tmp', result, {mode:0o600, flag:'wx', flush:true});
      renameSync(path+'.tmp',path);
      syncPath(directory);
    });
  } finally { client.close(); }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [source, directory, action, from, to] = process.argv.slice(2);
  if (action === 'apply') applyRehearsedMigration(source, directory, Number(from), Number(to));
  else console.log(JSON.stringify(await rehearseMigration(source, directory)));
}
