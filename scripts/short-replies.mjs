// Synthetic short answers are examples only. Historical rejected text is unknown.
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createFixtureServer } from '../src/audit.js';
import { pilotCases, omegaHandoff, runFixtureCheck, validateCompletion } from '../shift.mjs';

const root = await mkdtemp(join(tmpdir(), 'callout-short-'));
const server = createFixtureServer();
const examples = {
  28: ['PASS', 'PASS observed 404 expected 404'],
  29: ['PASS observed 200 expected 200', 'FLAG'],
  55: ['PASS observed 200 expected 200', 'FLAG observed 200/404 expected 200/200']
};
const rows = [];
try {
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  for (const c of pilotCases()) {
    const observation = await runFixtureCheck(server, c);
    const gateway = { live: true, async call(_, current, role, evidence) {
      const content = examples[current.index][role === 'reviewer' ? 0 : 1];
      return validateCompletion({
        choices: [{ finish_reason: 'stop', message: { content } }],
        usage: { prompt_tokens: 0, completion_tokens: 0 }
      }, role, evidence);
    }};
    const answers = await omegaHandoff(c, observation, undefined, {
      server, home: root, runStore: join(root, 'runs-' + c.index + '.json'),
      gateway, label: 'OFFLINE — SCRIPTED SHORT ANSWERS'
    });
    assert.deepEqual(answers.map(a => a.answer), examples[c.index]);
    for (const a of answers) {
      assert.equal(a.decisionFormat, a.answer.length === 4 ? 'label-only' : 'model-cited');
      assert.ok(a.omegaRunIds.length && a.reservedCostUsd === 0);
    }
    rows.push({ index: c.index, responses: answers.map(({answer, decisionFormat}) => ({ answer, decisionFormat })) });
  }
  assert.equal(rows.length, 3);
  console.log(JSON.stringify({ mode: 'Scripted examples on the revised build. Original deferred text unavailable.', paidCalls: 0, rows }, null, 2));
} finally {
  await new Promise(resolve => server.close(resolve));
  await rm(root, { recursive: true, force: true });
}
