import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { requestBody, validateCompletion, scriptedAssessment, buildCases, expectedStatus, reserveUpstreamCall, withinBudget, runShift, CAP_USD, PER_CALL_USD } from '../shift.mjs';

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
  const broken = Object.values(state.results).find(round => round.case.path === "/owner/broken");
  assert.equal(broken.evidence.status, 200);
  assert.equal(broken.evidence.destination.status, 404);
  assert.deepEqual(broken.answers.map(a => a.verdict), ["PASS", "FLAG"]);
  assert.doesNotMatch(broken.answers[0].answer, /404/);
  assert.match(broken.answers[1].answer, /404/);
});

test('request budget counts serialized UTF-8 bytes and leaves pricing margin', () => {
  const encode = content => requestBody([{ role: 'user', content }]);
  const fill = 'a'.repeat(1900 - Buffer.byteLength(encode('')));
  const body = encode(fill);
  assert.equal(Buffer.byteLength(body), 1900);
  assert.equal(JSON.parse(body).max_tokens, 3584);
  assert.throws(() => encode(fill.slice(1) + 'é'), /1900/);
  assert((1900 * 0.03 + 3584 * 0.13) / 1e6 < PER_CALL_USD);
});

test('usage and pricing take precedence over empty text and finish errors', () => {
  const choice = { finish_reason: 'length', message: { content: '', reasoning: 'discard' } };
  for (const usage of [undefined, { prompt_tokens: -1, completion_tokens: 1 },
    { prompt_tokens: 1, completion_tokens: 1.5 }, { prompt_tokens: 3000, completion_tokens: 3584 }]) {
    assert.throws(() => validateCompletion({ choices: [choice], usage }, 'reviewer'),
      { stopSpend: true, stage: 'pricing', role: 'reviewer', finishReason: 'length' });
  }
});

test('only a single stopped verdict succeeds and errors retain safe diagnostics', () => {
  const usage = { prompt_tokens: 100, completion_tokens: 50, extra: 'discard' };
  const parse = (finish_reason, content) => validateCompletion({
    usage, choices: [{ finish_reason, message: { content, reasoning: 'discard' } }]
  }, 'advocate');
  assert.equal(parse('stop', 'PASS observed 200 expected 200').costUsd, 0.0000095);
  for (const reason of ['length', undefined, 'tool_calls', 'discard']) {
    assert.throws(() => parse(reason, 'PASS observed 200 expected 200'), error => {
      assert.equal(error.stage, 'finish');
      assert.equal(error.role, 'advocate');
      assert.deepEqual(error.usage, { prompt_tokens: 100, completion_tokens: 50 });
      assert(!JSON.stringify(error).includes('discard'));
      return true;
    });
  }
  for (const text of [' ', ['PASS'], 'PASS or FLAG', 'DEFER unknown', 'maybe']) {
    assert.throws(() => parse('stop', text), { stage: 'answer', stopSpend: false });
  }
});

test('scripted assessment accepts a healthy destination and checks both hops', () => {
  const assess = (status, destination) => scriptedAssessment({ expected: 200 }, { status, destination: { status: destination } });
  assert.match(assess(200, 200), /^PASS/);
  assert.match(assess(404, 200), /^FLAG/);
  assert.match(assess(200, 404), /^FLAG/);
});

test('an exhausted output budget is distinct from empty text and retains only numeric diagnostics', () => {
  const usage = { prompt_tokens: 110, completion_tokens: 3584,
    completion_tokens_details: { reasoning_tokens: 3584, note: 'private' } };
  const message = { content: '', reasoning_content: 'private' };
  const read = finish_reason => validateCompletion({ usage, choices: [{ finish_reason, message }] }, 'reviewer');
  assert.throws(() => read('length'), err => {
    assert.equal(err.code, 'OUTPUT_LIMIT');
    assert.equal(err.usage.completion_tokens_details.reasoning_tokens, 3584);
    assert(!JSON.stringify(err).includes('private'));
    return true;
  });
  assert.throws(() => read('stop'), { code: 'EMPTY_MODEL_TEXT', role: 'reviewer' });
});
