import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {copyFileSync, createReadStream, mkdtempSync, rmSync} from 'node:fs';
import {join} from 'node:path';
import {pathToFileURL} from 'node:url';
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

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [source, directory] = process.argv.slice(2);
  console.log(JSON.stringify(await rehearseMigration(source, directory)));
}
