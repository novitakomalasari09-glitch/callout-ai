// End-to-end rehearsal. Uses the real local Omega CLI with scripted responses.
// No access to the paid provider or previous night-run state.
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createFixtureServer } from '../src/audit.js';
import { buildCases, omegaHandoff, runFixtureCheck, validateCompletion } from '../shift.mjs';

const root = await mkdtemp(join(tmpdir(), 'callout-rehearsal-'));
const server = createFixtureServer();
const rows = [];
let calls = 0;
try {
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  for (const c of buildCases()) {
    const observation = await runFixtureCheck(server, c);
    const follow = c.role === 'owner' && c.method === 'GET' && c.canonicalPath === '/owner/broken';
    // Inject the response callback at the same boundary used by live inference.
    const gateway = { live: true, async call(messages, current, role, evidence) {
      calls++;
      const secondHop = role === 'advocate' && follow;
      const observed = String(observation.status) + (secondHop ? '/404' : '');
      const expected = String(current.expected) + (secondHop ? '/200' : '');
      assert.deepEqual(evidence, { observed, expected });
      const decision = observed === expected ? 'PASS' : 'FLAG';
      const suffix = ' observed ' + observed + ' expected ' + expected;
      assert.ok(messages[0].content.endsWith('LABEL' + suffix));
      return validateCompletion({
        choices: [{ finish_reason: 'stop', message: { content: decision + suffix } }],
        usage: { prompt_tokens: 0, completion_tokens: 0 }
      }, role, evidence);
    }};
    const answers = await omegaHandoff(c, observation, undefined, {
      server, home: root, runStore: join(root, 'runs-' + c.index + '.json'),
      gateway, label: 'OFFLINE — SCRIPTED MODEL OUTPUT'
    });
    assert.deepEqual(answers.map(a => a.role), ['reviewer', 'advocate']);
    assert.ok(answers.every(a => a.omegaRunIds.length && a.reservedCostUsd === 0));
    const pair = answers.map(a => a.verdict).join('/');
    rows.push({ index: c.index, pair, status: observation.status, destination: observation.destination?.status });
    if (rows.length % 10 === 0) console.error(rows.length + ' offline rounds checked');
  }
  assert.equal(new Set(rows.map(row => row.index)).size, 73);
  assert.equal(calls, 146);
  assert.deepEqual(rows.filter(row => row.pair === 'PASS/FLAG').map(r => r.index), [29,55]);
  assert.equal(rows[28].pair, 'PASS/PASS');
  console.log(JSON.stringify({ mode: 'offline, scripted answers, real Omega CLI', paidCalls: 0, scriptedCalls: calls, rows }, null, 2));
} finally {
  await new Promise(resolve => server.close(resolve));
  await rm(root, { recursive: true, force: true });
}
