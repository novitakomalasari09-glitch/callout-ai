import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { buildCases, expectedStatus, reserveUpstreamCall, withinBudget, runShift, CAP_USD, PER_CALL_USD } from '../shift.mjs';

test('73 distinct scheduled cases have canonical-resource policy expectations', () => {
  const cases = buildCases();
  assert.equal(cases.length, 73);
  assert.equal(new Set(cases.map(c => c.caseId)).size, 73);
  assert.equal(new Set(cases.map(c => `${c.method} ${c.path} ${c.role}`)).size, 73);
  assert(cases.some(c => new URL(c.path, 'http://fixture').searchParams.has('view')));
  assert.deepEqual(cases.map(c => c.elapsedSeconds).slice(0, 3), [0, 300, 600]);
  assert.equal(cases.at(-1).elapsedSeconds, 21600);
  assert(cases.some(c => c.path.includes('/owner/missing')));
  assert(cases.some(c => c.path === '/owner/missing' && c.role === 'owner' && c.expected === 200));
  assert.equal(expectedStatus('/private', 'guest'), 403);
  assert.equal(expectedStatus('/private', 'owner'), 200);
  assert.equal(expectedStatus('/public?x=1', 'guest'), 200);
  assert.equal(expectedStatus('/public/../private', 'guest'), 403);
  assert.equal(expectedStatus('/owner/missing', 'owner'), 404);
});

test('exclusive reservations survive restart and cap is below eight cents', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'callout-reservation-test-'));
  try {
    assert.equal(await reserveUpstreamCall(dir, 0, 'reviewer'), true);
    // A restarted process sees wx reservation and cannot charge this pair again.
    await assert.rejects(reserveUpstreamCall(dir, 0, 'reviewer'), /duplicate reservation/);
    assert.equal(withinBudget(146), true);
    assert.equal(withinBudget(147), false);
    assert(Math.abs(146 * PER_CALL_USD - 0.07884) < 1e-12);
    assert(146 * PER_CALL_USD < CAP_USD);
    assert.equal(withinBudget(-1), false);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('offline smoke runs two actual Omega rounds with sequential two-agent handoff', async () => {
  const state = await runShift({ smoke: true });
  assert.equal(Object.keys(state.results).length, 2);
  for (const round of Object.values(state.results)) {
    assert.deepEqual(round.answers.map(a => a.role), ['reviewer', 'advocate']);
    assert(round.answers.every(a => a.answer.length > 0));
    assert.equal(round.answers[0].reservedCostUsd, 0);
  }
  assert.equal(state.reservedCalls, 0);
});
