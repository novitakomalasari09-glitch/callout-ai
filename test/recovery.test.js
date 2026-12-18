import test from 'node:test';
import assert from 'node:assert/strict';
import { omegaHandoff, withinBudget } from '../shift.mjs';

const c = { index: 0, path: '/private', method: 'GET', role: 'guest', expected: 403, canonicalPath: '/private' };
const observation = { status: 403, ownerStatus: 200, url: '/private' };

function fakeAgent(gatewayRequest) {
  return async (_path, _args, { env }) => {
    const endpoint = new URL(env.OMEGA_MODEL_BASE_URL + '/chat/completions');
    assert.ok(['127.0.0.1', '::1'].includes(endpoint.hostname), 'fake agent may only call loopback');
    const send = body => fetch(endpoint, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
    const body = { model: env.OMEGA_MODEL, messages: [{ role: 'user', content: 'local fake request' }] };
    let response;
    if (gatewayRequest) response = await gatewayRequest(send, body);
    else response = await send(body);
    if (!response.ok) {
      const error = new Error(await response.text());
      error.code = 'EMPTY_MODEL_TEXT';
      throw error;
    }
    const payload = await response.json();
    return { stdout: payload.choices[0].message.content };
  };
}

function response(text, runId) {
  return { text, runId, usage: { prompt_tokens: 1, completion_tokens: 1 }, reservedCostUsd: 0 };
}

function handoff(gateway, extra = {}) {
  return omegaHandoff(c, observation, undefined, {
    home: '/tmp/omega-recovery-test', runStore: '/tmp/omega-recovery-runs.json',
    gateway, label: 'test', runAgent: fakeAgent(extra.gatewayRequest), ...extra.options,
  });
}

test('concurrent identical requests share one dispatch per role; changed request gets HTTP 409', async () => {
  let dispatches = 0;
  const gate = {};
  gate.promise = new Promise(resolve => { gate.resolve = resolve; });
  const gateway = { live: true, async call(_messages, _case, role) { dispatches++; await gate.promise; return response(role === 'reviewer' ? 'PASS local evidence' : 'FLAG local counterexample', `${role}-id`); } };
  const run = handoff(gateway, { gatewayRequest: async (send, body) => {
    const first = send(body);
    const identical = send(body);
    const changed = send({ ...body, messages: [{ role: 'user', content: 'different request' }] });
    const changedResult = await changed;
    assert.equal(changedResult.status, 409);
    gate.resolve();
    const [a, b] = await Promise.all([first, identical]);
    assert.equal(a.status, 200);
    assert.equal(b.status, 200);
    return a;
  } });
  const answers = await run;
  assert.equal(dispatches, 2);
  assert.deepEqual(answers.map(answer => answer.role), ['reviewer', 'advocate']);
});

test('duplicate failed requests dispatch once and preserve EMPTY_MODEL_TEXT', async () => {
  let dispatches = 0;
  const gateway = { live: true, async call() { dispatches++; throw Object.assign(new Error('EMPTY_MODEL_TEXT'), { code: 'EMPTY_MODEL_TEXT' }); } };
  const runAgent = async (_path, _args, { env }) => {
    const endpoint = new URL(env.OMEGA_MODEL_BASE_URL + '/chat/completions');
    assert.equal(endpoint.hostname, '127.0.0.1');
    const body = JSON.stringify({ model: env.OMEGA_MODEL, messages: [{ role: 'user', content: 'same' }] });
    const request = () => fetch(endpoint, { method: 'POST', headers: { 'content-type': 'application/json' }, body });
    const [one, two] = await Promise.all([request(), request()]);
    assert.equal(one.status, 502);
    assert.equal(two.status, 502);
    throw new Error('transport failed');
  };
  await assert.rejects(omegaHandoff(c, observation, undefined, { home: '/tmp/test', runStore: '/tmp/runs', gateway, label: 'test', runAgent }), error => error.code === 'EMPTY_MODEL_TEXT');
  assert.equal(dispatches, 1);
});

test('interruption after reviewer persistence resumes without another reviewer call and retains its ID', async () => {
  let reviewerCalls = 0;
  let advocateCalls = 0;
  const gateway = { live: true, async call(_messages, _case, role) {
    if (role === 'reviewer') reviewerCalls++;
    else advocateCalls++;
    return response(role === 'reviewer' ? 'PASS reviewer evidence' : 'FLAG advocate evidence', `${role}-original-id`);
  } };
  const saved = {};
  // Interrupt after reviewer persistence, then resume from the saved answer.
  const interrupted = { ...gateway, async afterAnswer(role) { if (role === 'reviewer') throw new Error('interrupted afterAnswer'); } };
  await assert.rejects(omegaHandoff(c, observation, undefined, {
    home: '/tmp/test', runStore: '/tmp/runs', gateway: interrupted, label: 'test', runAgent: fakeAgent(),
    persistReviewer: async output => Object.assign(saved, { output }),
  }), /interrupted afterAnswer/);
  assert.equal(saved.output.providerResponseId, 'reviewer-original-id');
  assert.equal(advocateCalls, 0);
  const resumed = await omegaHandoff(c, observation, saved, { home: '/tmp/test', runStore: '/tmp/runs', gateway, label: 'test', runAgent: fakeAgent() });
  assert.equal(reviewerCalls, 1);
  assert.equal(advocateCalls, 1);
  assert.equal(resumed[0].providerResponseId, 'reviewer-original-id');
  assert.equal(resumed[0].answer, saved.output.answer);
});

test('unparseable and DEFER verdicts are rejected with specific codes', async () => {
  for (const [text, code] of [['uncertain', 'UNPARSEABLE_VERDICT'], ['DEFER insufficient evidence', 'DEFER_VERDICT']]) {
    const gateway = { live: true, async call() { return response(text, 'fake-id'); } };
    await assert.rejects(handoff(gateway), error => error.code === code);
  }
  assert.equal(withinBudget(1), true);
  assert.equal(withinBudget(147), false);
});
