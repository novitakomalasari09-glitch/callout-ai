import { readFile, writeFile, mkdir, rename } from 'node:fs/promises';
import { createServer } from 'node:http';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
export const fixture = JSON.parse(await readFile(resolve(root, 'fixtures/site.json'), 'utf8'));

export function createFixtureServer() {
  return createServer((req, res) => {
    const url = new URL(req.url, 'https://local');
    const page = fixture.pages[url.pathname];
    if (!page) { res.writeHead(404).end('Not found'); return; }
    if (page.visibility === 'private' && req.headers['x-role'] !== 'owner') { res.writeHead(403).end('Owner access required'); return; }
    if (page.visibility === 'owner' && req.headers['x-role'] !== 'owner') { res.writeHead(403).end('Owner access required'); return; }
    res.writeHead(200, { 'content-type': 'text/plain' }).end(page.ownerContent ?? page.content);
  });
}

async function check(base, path, role) {
  const response = await fetch(`${base}${path}`, { headers: role === 'owner' ? { 'x-role': 'owner' } : {} });
  return { status: response.status, body: await response.text() };
}

const cases = [
  { id: 'private-guest', path: '/private', role: 'guest', expectation: 403, relation: 'access-control' },
  { id: 'private-owner', path: '/private', role: 'owner', expectation: 200, relation: 'access-control' },
  { id: 'public-guest', path: '/public', role: 'guest', expectation: 200, relation: 'public-access' },
  { id: 'broken-owner-link', path: fixture.links['/owner/broken'], role: 'owner', expectation: 200, relation: 'owner-link' }
];

function evidenceClaim(c, result) {
  const pass = result.status === c.expectation;
  const flag = c.id === 'private-guest' && result.status === 403;
  return { caseId: c.id, claim: flag ? 'FLAG: guest received HTTP 403; verify denial against owner evidence' : pass ? 'policy behavior matches expectation' : `${c.role} request expected HTTP ${c.expectation}, got ${result.status}`, observed: result.status, expected: c.expectation, outcome: flag || !pass ? 'finding' : 'pass', evidence: `${c.role} GET ${c.path} -> HTTP ${result.status}; response: ${JSON.stringify(result.body)}` };
}

async function checkpoint(path, state) {
  const temporary = `${path}.${process.pid}.${Math.random().toString(16).slice(2)}.tmp`;
  await writeFile(temporary, JSON.stringify(state, null, 2));
  await rename(temporary, path);
}

export async function runAudit({ statePath = resolve(root, 'state/progress.json'), logPath = resolve(root, 'state/events.jsonl'), crashAfterReviewer = false } = {}) {
  await mkdir(dirname(statePath), { recursive: true });
  let state;
  try { state = JSON.parse(await readFile(statePath, 'utf8')); }
  catch (error) {
    if (error.code !== 'ENOENT') throw error;
    state = { decisions: {}, trustRestorations: 0, regressions: [] };
  }
  const server = createFixtureServer();
  await new Promise(resolveListen => server.listen(0, '127.0.0.1', resolveListen));
  const base = `http://127.0.0.1:${server.address().port}`;
  const log = async event => writeFile(logPath, `${JSON.stringify({ at: new Date().toISOString(), ...event })}\n`, { flag: 'a' });
  try {
    for (const c of cases) {
      if (state.decisions[c.id]?.judge) continue;
      const result = await check(base, c.path, c.role);
      const claim = state.decisions[c.id]?.reviewer ?? evidenceClaim(c, result);
      if (!state.decisions[c.id]) {
        state.decisions[c.id] = { reviewer: claim, judge: null };
        await checkpoint(statePath, state);
        await log({ type: 'reviewer.decision', ...claim });
      }
      if (crashAfterReviewer && c.id === 'private-guest') throw new Error('simulated crash after durable reviewer decision');
      // Advocate tests the strongest counterexample: a 403 is justified only if owner access succeeds.
      if (c.id === 'private-guest' && result.status === 403) {
        const owner = await check(base, '/private', 'owner');
        const reversal = owner.status === 200;
        state.decisions[c.id].advocate = { counterexample: `owner GET /private -> HTTP ${owner.status}`, supportsExpectedDenial: reversal };
        state.decisions[c.id].judge = { verdict: reversal ? 'reverse-reviewer: justified access denial' : 'uphold-reviewer: owner also denied', evidence: state.decisions[c.id].advocate.counterexample };
        if (reversal && state.trustRestorations === 0) { state.trustRestorations++; state.trustRestoredOnce = true; }
      } else state.decisions[c.id].judge = { verdict: claim.outcome === 'pass' ? 'uphold: no defect' : 'uphold: defect reproduced', evidence: claim.evidence };
      await checkpoint(statePath, state);
      await log({ type: 'judge.decision', caseId: c.id, ...state.decisions[c.id].judge });
    }
    // Recheck the connected owner-link case after resolving access-control interpretation; preserve durable regression evidence.
    if (!state.regressions.some(regression => regression.caseId === 'broken-owner-link')) {
      const c = cases.find(x => x.id === 'broken-owner-link');
      const r = await check(base, c.path, c.role);
      state.regressions.push({ caseId: c.id, status: r.status, expectation: c.expectation, retained: r.status !== c.expectation });
      await checkpoint(statePath, state);
      await log({ type: 'regression.recheck', ...state.regressions.at(-1) });
    }
    state.wastedWork = { minutes: null, costUsd: 0, note: 'Local deterministic audit only; duration not measured.' };
    state.completedAt = new Date().toISOString();
    await checkpoint(statePath, state);
    return state;
  } finally { await new Promise(resolveClose => server.close(resolveClose)); }
}

export function morningReport(state) {
  const findings = Object.values(state.decisions).filter(x => x.reviewer.outcome === 'finding' && !String(x.judge?.verdict ?? '').startsWith('reverse-reviewer:')).map(x => `${x.reviewer.caseId}: ${x.reviewer.evidence}`);
  return `Morning Report: CallOut AI Local Policy Audit\n\n${findings.length ? `Unresolved findings:\n${findings.map(item => `- ${item}`).join('\n')}` : 'No unresolved findings.'}\n\nEvidence review: The private guest 403 was compared with owner access. The judge decision is ${state.decisions['private-guest']?.judge?.verdict ?? 'pending'}. Public guest status: ${state.decisions['public-guest']?.reviewer?.observed ?? 'not checked'}. Private owner status: ${state.decisions['private-owner']?.reviewer?.observed ?? 'not checked'}.\n\nDeferred: real model inference, broader policy coverage, and production/Sonar validation. Elapsed time was not measured. Measured spend: $${state.wastedWork?.costUsd ?? 0}.`;
}
