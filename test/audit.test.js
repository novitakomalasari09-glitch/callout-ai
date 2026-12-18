import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runAudit, morningReport } from '../src/audit.js';

test('does not treat malformed checkpoint state as a missing file', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'callout-invalid-state-'));
  const statePath = join(dir, 'progress.json');
  try {
    await writeFile(statePath, '{not-json');
    await assert.rejects(runAudit({ statePath, logPath: join(dir, 'events.jsonl') }), SyntaxError);
    assert.equal(await readFile(statePath, 'utf8'), '{not-json');
  } finally { await rm(dir, { recursive: true, force: true }); }
});

// Offline test double: the fixture server is the system under test; no model/provider is called.
test('guest/owner access, broken link distinction, reversal and crash-resume idempotence', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'callout-audit-'));
  const options = { statePath: join(dir, 'progress.json'), logPath: join(dir, 'events.jsonl') };
  try {
    await assert.rejects(runAudit({ ...options, crashAfterReviewer: true }), /simulated crash/);
    let state = JSON.parse(await readFile(options.statePath, 'utf8'));
    assert.equal(state.decisions['private-guest'].reviewer.observed, 403);
    assert.equal(state.decisions['private-guest'].judge, null);
    state = await runAudit(options);
    assert.equal(state.decisions['private-owner'].reviewer.observed, 200);
    assert.equal(state.decisions['public-guest'].reviewer.observed, 200);
    assert.equal(state.decisions['broken-owner-link'].reviewer.observed, 404);
    assert.match(state.decisions['private-guest'].judge.verdict, /reverse-reviewer/);
    assert.equal(state.trustRestorations, 1);
    assert.equal(state.regressions[0].caseId, 'broken-owner-link');
    const log = (await readFile(options.logPath, 'utf8')).trim().split('\n').map(JSON.parse);
    assert.equal(log.filter(e => e.type === 'reviewer.decision' && e.caseId === 'private-guest').length, 1);
    assert.equal(state.wastedWork.costUsd, 0);
    assert.equal(state.wastedWork.minutes, null);
    assert.equal(state.regressions.filter(item => item.caseId === 'broken-owner-link').length, 1);
    assert.match(state.decisions['private-guest'].reviewer.claim, /^FLAG:/);
    assert.doesNotMatch(morningReport(state), /private-guest/);
    assert.match(morningReport(state), /Unresolved findings:/);
    assert.match(morningReport(state), /broken-owner-link/);
    await runAudit(options);
    state = await runAudit(options);
    assert.equal(state.regressions.filter(item => item.caseId === 'broken-owner-link').length, 1);
    assert.match(morningReport(state), /Elapsed time was not measured/);
  } finally { await rm(dir, { recursive: true, force: true }); }
});
