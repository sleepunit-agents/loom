import assert from 'node:assert/strict';
import {installCommand} from './install-command.mjs';
import {createHash, randomUUID} from 'node:crypto';
import {readFileSync, renameSync, writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {checksum, openMigrationSource} from './household-migration-rehearsal.mjs';
import {approvalService} from '../dist/apps/approvals.js';
import {dataDatabase} from '../dist/core/data/database.js';
import {householdOwners} from '../dist/shared-sharing.js';

const migrationTimeoutMs = 15 * 60_000;
function read(path) {
  try { return JSON.parse(readFileSync(path, 'utf8')); }
  catch (error) { if (error.code === 'ENOENT') return null; throw error; }
}
function save(path, value) {
  const tmp = path + '.' + randomUUID();
  writeFileSync(tmp, JSON.stringify(value), {flag: 'wx', mode: 0o600});
  renameSync(tmp, path);
}
const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');

// The installer supplies a private, single-writer directory unique to this request.
// Cache the successful rehearsal across the owner's answer. Never accept evidence
// or an approval id from the requesting conversation.
export function createMigrationPorts({databasePath, databaseId, evidenceDirectory, conversation, agent, member, project}) {
  const resultFile = join(evidenceDirectory, 'migration-evidence.json');
  function receipt({target, before}) {
    const saved = read(resultFile);
    if (saved) {
      assert.equal(saved.target, target, 'Rehearsal belongs to another target');
      assert.deepEqual(saved.before, before, 'Installed build or schema changed since rehearsal');
    }
    return saved;
  }
  function card(input, recovery) {
    const {target, before, evidence} = input;
    const saved = receipt(input);
    assert.ok(saved, 'Missing rehearsal');
    assert.deepEqual(saved.evidence, evidence);
    const finalRecovery = recovery ? read(join(evidenceDirectory,'migration-final-recovery.json')) : null;
    const details = {target, installed:before, rehearsal:evidence, ...(recovery ? {finalRecovery} : {})};
    const exact = 'household:' + (recovery ? 'migration-recovery:' : 'migration-install:') + target + ':' + digest(saved);
    const client = openMigrationSource(databasePath, {}, databaseId);
    try {
      client.pragma('foreign_keys = ON');
      const db = dataDatabase(client);
      const approvals = approvalService(db);
      return client.transaction(() => {
        // This database transaction owns both the identity and state of the card.
        // A lost process can retry whether SQLite committed it or rolled it back.
        const matches = client.prepare("SELECT id FROM approvals WHERE target=? AND kind='command'").all(exact);
        if (!matches.length) {
          const wording = recovery ? 'Review recovery for the failed migration install' : 'Install the rehearsed database migration';
          approvals.request({
            agent, member, actingFor: member, project, conversation, askedFrom: conversation,
            kind: 'command', target: exact, what: wording,
            why: recovery ? (finalRecovery ? 'The install failed. The final recovery image was tested under the database write lock immediately before migration.' : 'The install stopped before a final recovery image was recorded.') : 'The merged build changes the household database.',
            ask: wording + ' for build ' + target + '?',
            ifYes: recovery ? 'Start a recovery review. Restoring live data requires a separate owner decision.' : 'Drain the household, test a fresh rollback image of its latest data, then apply this migration and install on both machines.',
            ifNo: recovery ? 'Leave the failed install for the owner to inspect.' : 'Keep the installed build.',
            details: JSON.stringify(details, null, 2),
          });
          return 'pending';
        }
        assert.equal(matches.length, 1, 'Conflicting cards for this exact rehearsal');
        const existing = approvals.get(matches[0].id);
        assert.equal(existing.conversation, conversation);
        assert.equal(existing.agent, agent);
        assert.equal(existing.member, member);
        assert.equal(existing.project, project ?? null);
        assert.equal(existing.askedFrom, conversation);
        assert.equal(existing.actingFor, member);
        assert.deepEqual(JSON.parse(existing.details), details);
        if (existing.state === 'pending') return 'pending';
        if (existing.state !== 'allowed' || !householdOwners(db).includes(existing.decidedBy)) return 'denied';
        if (recovery || input.spend === false) return 'allowed';
        if (typeof input.reserve !== 'function') throw Error('Missing live install reservation');
        input.reserve();
        return approvals.use(existing.id, agent, 'command', exact).ok ? 'allowed' : 'denied';
      }).immediate();
    } finally { client.close(); }
  }
  return {
    cached: input => receipt(input)?.evidence ?? null,
    async rehearse({target, checkout, before}) {
      const saved = receipt({target, before});
      if (saved) return saved.evidence;
      const script = join(checkout, 'scripts/household-migration-rehearsal.mjs');
      const stdout = await installCommand(process.execPath, [script, databasePath, evidenceDirectory, databaseId], {cwd: checkout, timeoutMs:migrationTimeoutMs});
      const evidence = JSON.parse(stdout);
      assert.equal(evidence.from, before.schema);
      assert.ok(evidence.to > evidence.from && evidence.rollback.tested);
      save(resultFile, {target, before, evidence});
      return evidence;
    },
    async authorize(input) {
      const saved = receipt(input);
      assert.ok(saved, 'Missing rehearsal');
      const rollback = saved.evidence.rollback;
      if (input.spend !== false) assert.equal(await checksum(rollback.snapshot), rollback.sha256, 'Rollback snapshot changed');
      return card(input, false);
    },
    async apply(input) {
      const saved = receipt(input);
      assert.deepEqual(saved?.evidence, input.evidence);
      const script = join(input.checkout, 'scripts/household-migration-rehearsal.mjs');
      await installCommand(process.execPath, [script, databasePath, evidenceDirectory, databaseId, 'apply', String(saved.evidence.from), String(saved.evidence.to)], {cwd:input.checkout, timeoutMs:migrationTimeoutMs});
      const final = read(join(evidenceDirectory,'migration-final-recovery.json'));
      assert.ok(final?.rollback.tested, 'Missing final rollback proof');
    },
    failed: input => card(input, true),
  };
}
