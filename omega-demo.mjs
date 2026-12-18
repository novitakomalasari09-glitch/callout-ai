import { execFile as execFileCallback } from 'node:child_process';
import { promisify } from 'node:util';
import { createServer } from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { runAudit } from './src/audit.js';

const execFile = promisify(execFileCallback);
const app = dirname(fileURLToPath(import.meta.url));
const model = 'alibaba/qwen3.7-flash';
const live = process.argv.includes('--live');
const observations = await runAudit({ statePath: resolve(tmpdir(), `callout-demo-${process.pid}.json`), logPath: resolve(tmpdir(), `callout-demo-${process.pid}.jsonl`) });
const input = JSON.stringify({ observations: Object.values(observations.decisions).map(({ reviewer }) => ({ caseId: reviewer.caseId, observed: reviewer.observed, expected: reviewer.expected, evidence: reviewer.evidence })) });
const scripted = [
  'FLAG private-guest: the guest request returned HTTP 403. This is suspicious until checked against the owner evidence.',
  'The owner request returned HTTP 200, supporting the expected private-page denial. The reviewer FLAG is resolved; the 404 owner link remains an unresolved destination finding.'
];
let requestCount = 0;
let relayRequests = [];
const server = createServer(async (req, res) => {
  if (req.method !== 'POST' || req.url !== '/v1/chat/completions') { res.writeHead(404).end(); return; }
  let raw = '';
  for await (const chunk of req) raw += chunk;
  let body;
  try { body = JSON.parse(raw); } catch { res.writeHead(400).end(); return; }
  if (requestCount >= 2) { res.writeHead(429).end(); return; }
  requestCount++;
  if (live) {
    try {
      const { system, user } = relayRequests[requestCount - 1];
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), 60_000);
      let upstream;
      try {
        upstream = await fetch('https://api.sandbase.ai/v1/chat/completions', { method: 'POST', redirect: 'error', signal: controller.signal, headers: { authorization: `Bearer ${process.env.SANDBASE_API_KEY}`, 'content-type': 'application/json' }, body: JSON.stringify({ model, messages: [{ role: 'system', content: system }, { role: 'user', content: user }], max_tokens: 4096, stream: false }) });
      } finally { clearTimeout(timeout); }
      const payload = await upstream.json();
      const text = payload?.choices?.[0]?.message?.content;
      if (!upstream.ok || typeof text !== 'string' || !text.trim()) { res.writeHead(502).end('Invalid upstream response'); return; }
      if (typeof payload.usage?.prompt_tokens === 'number') console.log(payload.usage.prompt_tokens);
      if (typeof payload.usage?.completion_tokens === 'number') console.log(payload.usage.completion_tokens);
      if (body.stream) {
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: text }, index: 0 }] })}\n\n`);
        res.end('data: [DONE]\n\n');
        return;
      }
      const response = { choices: [{ message: { role: 'assistant', content: text }, finish_reason: payload.choices[0].finish_reason ?? 'stop', index: 0 }] };
      if (payload.usage && typeof payload.usage === 'object') response.usage = payload.usage;
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(response));
    } catch { res.writeHead(502).end('Upstream request failed'); }
    return;
  }
  const text = scripted[requestCount - 1];
  if (body.stream) {
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: text }, index: 0 }] })}\n\n`);
    res.end('data: [DONE]\n\n');
  } else res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ choices: [{ message: { role: 'assistant', content: text }, finish_reason: 'stop', index: 0 }] }));
});
server.listen(0, '127.0.0.1');
await new Promise(resolveListen => server.once('listening', resolveListen));
const home = await mkdtemp(resolve(tmpdir(), 'callout-omega-home-'));
try {
  const gateway = `http://127.0.0.1:${server.address().port}/v1`;
  const env = { PATH: `${dirname(process.execPath)}:${process.env.PATH ?? ''}`, HOME: home, OMEGA_MODEL_BASE_URL: gateway, OMEGA_MODEL: model, OMEGA_TELEMETRY: '0' };
  if (live) {
    if (!process.env.SANDBASE_API_KEY) throw new Error('--live requires SANDBASE_API_KEY in the parent environment');

  }
  let reviewerOutput;
  const roles = [
    { role: 'reviewer', spec: 'omega/reviewer.omega.agent.json', instructions: 'Use only supplied HTTP observations and policy expectations. State evidence and uncertainty. Do not call tools, providers, or the network. Answer in under 75 words. /no_think' },
    { role: 'advocate', spec: 'omega/advocate.omega.agent.json', instructions: 'Assess the guest HTTP 403 and owner evidence, then assess the owner-link HTTP 404. Decide whether the denial is justified and whether the destination is broken. Cite only supplied observations; do not infer verdicts not supported by evidence. Do not call tools or the network. Answer in under 75 words. /no_think' }
  ];
  for (const { role, spec, instructions } of roles) {
    const roleInput = role === 'reviewer' ? input : JSON.stringify({observations: JSON.parse(input).observations, reviewerOutput});
    if (Buffer.byteLength(roleInput) >= 8000) throw new Error(`${role} input exceeds the 8,000-byte limit`);
    relayRequests.push({ system: instructions, user: roleInput });
    const { stdout } = await execFile(resolve(app, 'node_modules/.bin/omega'), ['run', '--spec', resolve(app, spec), '--backend', 'gateway', '--model', model, '--input', roleInput, '--no-mcp', '--no-learned-skills', '--no-route-policy', '--durable', '--run-store', resolve(home, 'runs.json'), '--retries', '0'], { cwd: home, env, timeout: 120_000, maxBuffer: 1_000_000 });
    if (!stdout.trim()) throw new Error(`${role} returned no output`);
    if (role === 'reviewer') reviewerOutput = stdout.trim();
    console.log(`${role.toUpperCase()} (${live ? 'Sandbase live relay' : 'synthetic fixture via local offline scripted gateway'}):\n${stdout.trim()}\n`);
  }
  if (requestCount !== 2) throw new Error(`Expected exactly two gateway requests, got ${requestCount}`);
} finally {
  server.close();
  await rm(home, { recursive: true, force: true });
  await rm(resolve(tmpdir(), `callout-demo-${process.pid}.json`), { force: true });
  await rm(resolve(tmpdir(), `callout-demo-${process.pid}.jsonl`), { force: true });
}
