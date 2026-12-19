import test from 'node:test';
import assert from 'node:assert/strict';
import { buildCases, pilotCases, runShift, PER_CALL_USD, deferredRecord, omegaHandoff, validateCompletion } from '../shift.mjs';

const id = '00000000-0000-4000-8000-000000000028';
const slot = buildCases()[28];
const comparison = { observed: '404', expected: '404' };
const correct = 'PASS observed 404 expected 404';
const usage = { prompt_tokens: 101, completion_tokens: 1369, total_tokens: 1470 };
function payload(content, finish_reason = 'stop') {
  return { id, usage, choices: [{ finish_reason, message: { content, reasoning: 'do not log' } }] };
}
function parse(content, evidence = comparison) {
  return validateCompletion(payload(content), 'advocate', evidence);
}

test('slot 28 allows an expected 404 on guest OPTIONS, using a synthetic answer', () => {
  assert.deepEqual([slot.path, slot.role, slot.method, slot.expected], ['/private/', 'guest', 'OPTIONS', 404]);
  assert.equal(parse(correct).text, correct);
  assert.equal(parse('  pass observed 404 expected 404. ').runId, id);
  assert.equal(parse('FLAG observed 404 expected 200', { observed: '404', expected: '200' }).costUsd, 0.000181);
});

test('slot 29 and 55 require evidence for both hops, including a healthy alternative', () => {
  for (const dest of ['404','200']) {
    const evidence = { observed: '200/' + dest, expected: '200/200' };
    const good = dest === '404' ? 'FLAG' : 'PASS';
    const bad = dest === '404' ? 'PASS' : 'FLAG';
    const suffix = ' observed 200/' + dest + ' expected 200/200';
    assert.equal(parse(good + suffix, evidence).text, good + suffix);
    assert.throws(() => parse(bad + suffix, evidence), { code: 'CONTRADICTORY_VERDICT' });
    assert.throws(() => parse('PASS observed 200 expected 200', evidence), { code: 'EVIDENCE_MISMATCH' });
  }
});

test('invalid and incomplete answers never become a decision', () => {
  for (const [text, code] of [
    ['', 'EMPTY_MODEL_TEXT'], ['DEFER', 'DEFER_VERDICT'], ['**PASS**', 'UNPARSEABLE_VERDICT'],
    ['PASS or FLAG', 'UNPARSEABLE_VERDICT'], ['PASS repeated PASS', 'UNPARSEABLE_VERDICT'],
    ['maybe', 'UNPARSEABLE_VERDICT'], ['PASS observed', 'INVALID_FACT_FORMAT'],
    ['PASS observed 404 expected 404 except', 'INVALID_FACT_FORMAT'],
    ['PASS\nobserved 404 expected 404', 'INVALID_LINE'],
    ['FLAG observed 404 expected 404', 'CONTRADICTORY_VERDICT'],
    ['PASS observed 200 expected 200', 'EVIDENCE_MISMATCH']
  ]) assert.throws(() => parse(text), { code, stage: 'answer', stopSpend: false });
});

test('failed validation retains the response ID, never model content or reasoning', () => {
  for (const [body, code] of [
    [payload('do not log'), 'UNPARSEABLE_VERDICT'],
    [payload('', 'length'), 'OUTPUT_LIMIT'],
    [payload(''), 'EMPTY_MODEL_TEXT'],
    [{ ...payload(correct), usage: null }, 'INVALID_USAGE'],
    [{ ...payload(correct), choices: [] }, 'INVALID_FINISH'],
    [{ ...payload(correct), choices: [...payload(correct).choices, ...payload(correct).choices] }, 'UNPARSEABLE_VERDICT']
  ]) {
    assert.throws(() => validateCompletion(body, 'advocate', comparison), err => {
      const row = deferredRecord(err, { status: 404 });
      assert.equal(row.code, code);
      assert.equal(row.providerResponseId, id);
      assert.equal(row.role, 'advocate');
      assert.doesNotMatch(JSON.stringify([row, err]), /do not log|PASS observed/);
      return true;
    });
  }
  const unsafe = { ...payload('unknown'), id: 'private text' };
  assert.throws(() => validateCompletion(unsafe, 'advocate', comparison), { providerResponseId: null });
  const action = payload(correct);
  action.choices[0].message.tool_calls = [{ name: 'do not log' }];
  assert.throws(() => validateCompletion(action, 'advocate', comparison), { code: 'UNEXPECTED_ACTION' });
});

async function loopback(_bin, _args, { env }) {
  const url = new URL(env.OMEGA_MODEL_BASE_URL + '/chat/completions');
  assert.equal(url.hostname, '127.0.0.1');
  const reply = await fetch(url, { method: 'POST', body: '{}' });
  if (!reply.ok) throw new Error('upstream rejected');
  return { stdout: (await reply.json()).choices[0].message.content };
}
test('an ambiguous advocate result after restart keeps its ID without retry or re-scoring', async () => {
  const calls = [];
  const gateway = { live: true, async call(messages, c, role, evidence) {
    calls.push(role);
    assert.equal(c.index, 28);
    assert.deepEqual(evidence, comparison);
    assert.ok(messages[0].content.endsWith('LABEL observed 404 expected 404'));
    return validateCompletion(payload('PASS or FLAG'), role, evidence);
  }};
  const observation = { status: 404 };
  const prior = { output: { role: 'reviewer', answer: correct, verdict: 'PASS' } };
  await assert.rejects(omegaHandoff(slot, observation, prior, {
    home: '/tmp', runStore: 'unused', gateway, label: 'offline', runAgent: loopback
  }), error => {
    const record = deferredRecord(error, observation);
    assert.equal(record.role, 'advocate');
    assert.equal(record.code, 'UNPARSEABLE_VERDICT');
    assert.equal(record.contentBytes, 12);
    assert.equal(record.providerResponseId, id);
    assert.deepEqual(record.usage, usage);
    assert.equal(record.finishReason, 'stop');
    assert.equal(record.verdict, undefined);
    assert.doesNotMatch(JSON.stringify(record), /PASS or FLAG/);
    return true;
  });
  assert.deepEqual(calls, ['advocate']);
});

test('altered agent stdout cannot replace a valid provider decision', async () => {
  const gateway = { live: true, async call() { return parse(correct); } };
  const runAgent = async (...args) => {
    await loopback(...args);
    return { stdout: 'FLAG observed 404 expected 404' };
  };
  await assert.rejects(omegaHandoff(slot, { status: 404 }, undefined, {
    home: '/tmp', runStore: 'unused', gateway, label: 'offline', runAgent
  }), { code: 'AGENT_OUTPUT_CHANGED', providerResponseId: id });
});

test('the separate pilot selects three cases and requires explicit metered mode', async () => {
  const cases = pilotCases();
  assert.deepEqual(cases.map(c => c.index), [28, 29, 55]);
  assert.ok(cases.every(c => c.elapsedSeconds === 0));
  assert.equal(buildCases()[28].elapsedSeconds, 8400);
  assert.ok(cases.length * 2 * PER_CALL_USD <= 0.00324);
  await assert.rejects(runShift({ pilot: true, smoke: true }), /explicit live mode/);
});

test('a standalone label stays a label and can never supply missing evidence', () => {
  assert.equal(parse(correct).decisionFormat, 'model-cited');
  assert.equal(parse('PASS').decisionFormat, 'label-only');
  assert.equal(parse('PASS').text, 'PASS');
  assert.throws(() => validateCompletion(payload('PASS'), 'reviewer'), { code: 'MISSING_EVIDENCE' });
  assert.throws(() => parse('FLAG'), { code: 'CONTRADICTORY_VERDICT' });
  const broken = { observed: '200/404', expected: '200/200' };
  assert.equal(parse('FLAG', broken).decisionFormat, 'label-only');
  assert.throws(() => parse('PASS', broken), { code: 'CONTRADICTORY_VERDICT' });
  for (const bad of [{}, {observed:'200', expected:'200/200'}, {observed:'abc', expected:'abc'}])
    assert.throws(() => parse('PASS', bad), { code: 'MISSING_EVIDENCE' });
});

test('slot 28 carries the exact short model reply through handoff without inventing a fact', async () => {
  const gateway = { live: true, async call(_, __, role, evidence) {
    return validateCompletion(payload(role === 'reviewer' ? 'PASS' : correct), role, evidence);
  }};
  const answers = await omegaHandoff(slot, { status: 404 }, undefined, {
    home: '/tmp', runStore: 'unused', gateway, label: 'offline', runAgent: loopback
  });
  assert.deepEqual(answers.map(a => a.answer), ['PASS', correct]);
  assert.deepEqual(answers.map(a => a.decisionFormat), ['label-only', 'model-cited']);
});
