import { execFile as execFileCb } from 'node:child_process';
import { promisify } from 'node:util';
import { createServer } from 'node:http';
import { mkdtemp, mkdir, readFile, writeFile, open, rename, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, resolve, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createFixtureServer, fixture } from './src/audit.js';

const execFile = promisify(execFileCb);
const APP = dirname(fileURLToPath(import.meta.url));
export const MODEL = 'alibaba/qwen3.7-flash';
export const CAP_USD = 0.08;
export const PER_CALL_USD = 0.00054;
export const STARTS = Array.from({ length: 73 }, (_, i) => i * 300);
const LIVE_DIR = resolve(APP, 'runs/night-02');
const LIVE_URL = 'https://api.sandbase.ai/v1/chat/completions';

const resources = ['/private', '/public', '/owner/broken', '/owner/missing', '/private/'];
const methods = ['GET', 'HEAD', 'POST', 'OPTIONS'];
const variants = resources.flatMap(path => methods.flatMap(method => ['', '?view=shift'].map(query => ({ path, method, query }))));
function canonical(path) {
  try { return new URL(path, 'https://fixture.invalid').pathname; } catch { return path.split('?')[0]; }
}
export function expectedStatus(path, role) {
  const resource = canonical(path);
  const page = fixture.pages[resource];
  if (!page) return 404;
  if ((page.visibility === 'private' || page.visibility === 'owner') && role !== 'owner') return 403;
  return 200;
}
export function buildCases() {
  const combinations = variants.flatMap(v => ['guest', 'owner'].map(role => ({ ...v, role })));
  return STARTS.map((elapsed, index) => {
    const { role, ...v } = combinations[(index * 37) % combinations.length];
    const path = `${v.path}${v.query}`;
    const ownerLink = v.path === '/owner/missing';
    return { index, elapsedSeconds: elapsed, role, ...v, path, expected: ownerLink ? (role === 'owner' ? 200 : 403) : expectedStatus(path, role), canonicalPath: canonical(path), caseId: `slot-${String(index).padStart(2, '0')}` };
  });
}
const atomic = async (path, value) => {
  const temp = `${path}.${process.pid}.tmp`;
  await writeFile(temp, JSON.stringify(value)); await rename(temp, path);
};
const append = (path, event) => writeFile(path, `${JSON.stringify({ timestamp: new Date().toISOString(), ...event })}\n`, { flag: 'a' });

export async function runFixtureCheck(server, c) {
  const address = server.address();
  const url = new URL(c.path, `http://127.0.0.1:${address.port}`);
  if (url.hostname !== '127.0.0.1' || url.port !== String(address.port)) throw new Error('fixture host violation');
  const response = await fetch(url, { method: c.method, headers: c.role === 'owner' ? { 'x-role': 'owner' } : {} });
  const body = c.method === 'HEAD' ? '' : await response.text();
  return { status: response.status, body, timestamp: new Date().toISOString(), method: c.method, url: `${url.pathname}${url.search}`, role: c.role };
}
function evidenceText(c, observation) {
  return `${c.role} ${c.method} ${observation.url} -> HTTP ${observation.status}; expected ${c.expected}; canonical resource ${c.canonicalPath}; content ${JSON.stringify(observation.body)}`;
}
function clip(value, max = 850) { return String(value ?? '').slice(-max); }

export async function omegaHandoff(c, observation, prior, { home, runStore, gateway, label, runAgent = execFile, persistReviewer = async () => {} }) {
  let reviewer = typeof prior === 'string' ? prior : prior?.answer ?? '';
  const outputs = prior?.output ? [prior.output] : [];
  const servers = new Map();
  const slots = new Map();
  let pricingAnomaly;
  for (const role of ['reviewer', 'advocate']) {
  if (role === 'reviewer' && prior?.output) continue;
  if (role === 'advocate' && outputs[0]) reviewer = outputs[0].answer;
  const slot = { input: null, promise: null, response: null, failure: null };
  slots.set(role, slot);
  const local = createServer(async (req, res) => {
    if (req.method !== 'POST' || req.url !== '/v1/chat/completions') { res.writeHead(404).end(); return; }
    let raw = ''; for await (const chunk of req) raw += chunk;
    let body; try { body = JSON.parse(raw); } catch { res.writeHead(400).end(); return; }
    const callRole = role;
    const fingerprint = raw;
    if (slot.promise) {
      if (slot.input !== fingerprint) { res.writeHead(409).end(); return; }
      try { const result = await slot.promise; send(result); } catch { res.writeHead(502).end('Provider call failed'); }
      return;
    }
    slot.input = fingerprint;
    slot.promise = (async () => {
    const activeMessages = [{ role: 'user', content: callRole + ' judge access. Start with PASS, FLAG or DEFER, then explain in 40 words. ' + evidenceText(c, observation) + ' Owner GET status ' + observation.ownerStatus + (callRole === 'advocate' ? ' Check reviewer claim: ' + clip(reviewer, 400) : '') + ' /no_think' }];
    if (gateway.live) {
      try {
        const payload = await gateway.call(activeMessages, c, callRole);
        slot.response = payload;
        const text = payload.text;
        const wire = body.stream ? `data: ${JSON.stringify({ choices: [{ delta: { content: text }, index: 0 }] })}\n\ndata: [DONE]\n\n` : JSON.stringify({ choices: [{ message: { role: 'assistant', content: text }, finish_reason: 'stop', index: 0 }], usage: payload.usage });
        return { stream: Boolean(body.stream), wire, text, payload };
      } catch (err) { slot.failure = err; if (err.stopSpend) pricingAnomaly = err; throw err; }
    } else {
      const text = callRole === 'reviewer' ? `PASS Observed HTTP ${observation.status}, expected ${c.expected}.` : `FLAG Counterexample: owner GET returned ${observation.ownerStatus ?? 'not checked'}; reviewer verdict: ${clip(reviewer, 180)}.`;
      const wire = body.stream ? `data: ${JSON.stringify({ choices: [{ delta: { content: text }, index: 0 }] })}\n\ndata: [DONE]\n\n` : JSON.stringify({ choices: [{ message: { role: 'assistant', content: text }, finish_reason: 'stop', index: 0 }] });
      return { stream: Boolean(body.stream), wire, text, payload: null };
    }
    })();
    try { const result = await slot.promise; slot.response = result; send(result); }
    catch { res.writeHead(502).end('Provider call failed'); }
    function send(result) {
      if (result.stream) { res.writeHead(200, { 'content-type': 'text/event-stream' }); res.end(result.wire); }
      else res.writeHead(200, { 'content-type': 'application/json' }).end(result.wire);
    }
  });
  await new Promise(r => local.listen(0, '127.0.0.1', r));
  servers.set(role, local);
  }
  const envFor = role => ({ PATH: `${dirname(process.execPath)}:${process.env.PATH ?? ''}`, HOME: home, OMEGA_MODEL_BASE_URL: `http://127.0.0.1:${servers.get(role).address().port}/v1`, OMEGA_MODEL: gateway.model ?? MODEL, OMEGA_TELEMETRY: '0' });
  try {
    for (const [i, role] of ['reviewer', 'advocate'].entries()) {
      if (i === 0 && outputs[0]) continue;
      const spec = resolve(APP, `omega/${role}.omega.agent.json`);
      const input = JSON.stringify({ label, case: c, evidence: evidenceText(c, observation), observed: observation, ownerCounterexample: { path: c.canonicalPath, status: observation.ownerStatus }, priorAnswer: i ? clip(reviewer) : undefined });
      let stdout;
      try { ({ stdout } = await runAgent(resolve(APP, 'node_modules/.bin/omega'), ['run', '--spec', spec, '--backend', 'gateway', '--model', gateway.model ?? MODEL, '--input', input, '--no-mcp', '--no-learned-skills', '--no-route-policy', '--durable', '--run-store', runStore, '--retries', '0'], { cwd: home, env: envFor(role), timeout: 120000, maxBuffer: 1000000 })); }
      catch (err) { throw pricingAnomaly ?? slots.get(role)?.failure ?? err; }
      const roleState = slots.get(role);
      if (roleState?.failure || !roleState?.response) throw pricingAnomaly ?? roleState?.failure ?? Object.assign(new Error('missing provider response'), { code: 'MISSING_MODEL_RESPONSE' });
      const answer = stdout.split('Durable run:')[0].trim();
      if (!answer) throw Object.assign(new Error('EMPTY_MODEL_TEXT'), { code: 'EMPTY_MODEL_TEXT' });
      const verdict = answer.match(/^(PASS|FLAG|DEFER)\b/i)?.[1]?.toUpperCase();
      if (verdict === 'DEFER') throw Object.assign(new Error('DEFER verdict'), { code: 'DEFER_VERDICT' });
      if (!verdict) throw Object.assign(new Error('UNPARSEABLE_VERDICT'), { code: 'UNPARSEABLE_VERDICT' });
      const responsePayload = slots.get(role)?.response;
      const output = { role, answer, verdict, omegaRunIds: stdout.match(/durable_run_[a-f0-9-]+/ig) ?? [], providerResponseId: responsePayload?.payload?.runId ?? null, usage: responsePayload?.payload?.usage ?? null, reservedCostUsd: responsePayload?.payload?.reservedCostUsd ?? 0 };
      outputs.push(output);
      if (role === 'reviewer') { reviewer = answer; await persistReviewer(output); }
      await gateway.afterAnswer?.(role, output);
    }
  } finally { await Promise.all([...servers.values()].map(local => new Promise(r => local.close(r)))); }
  return outputs;
}

export async function reserveUpstreamCall(dir, index, role) {
  const reservation = join(dir, 'reservations', `${index}-${role}.json`);
  await mkdir(dirname(reservation), { recursive: true });
  const handle = await open(reservation, 'wx').catch(error => { if (error.code === 'EEXIST') return null; throw error; });
  if (!handle) throw new Error(`duplicate reservation for ${index}-${role}`);
  await handle.writeFile(JSON.stringify({ reservedAt: new Date().toISOString(), index, role, amountUsd: PER_CALL_USD })); await handle.close();
  return true;
}
export function withinBudget(reservedCalls) { return Number.isInteger(reservedCalls) && reservedCalls >= 0 && reservedCalls <= 146 && reservedCalls * PER_CALL_USD <= CAP_USD; }

async function liveCall(messages, c, role, dir, state) {
  await reserveUpstreamCall(dir, c.index, role);
  state.reservedCalls++;
  await atomic(join(dir, 'state.json'), state);
  if (!withinBudget(state.reservedCalls)) throw new Error('hard spend cap exceeded');
  const body = JSON.stringify({ model: MODEL, messages: [{ role: 'system', content: 'Use only synthetic local fixture evidence. Do not request tools, network, secrets, or private data. Return a concise English verdict.' }, ...messages], max_tokens: 3072, stream: false });
  if (Buffer.byteLength(body, 'utf8') > 3200) throw new Error('upstream request exceeds 3200 bytes');
  const controller = new AbortController(); const timer = setTimeout(() => controller.abort(), 65000);
  try {
    const response = await fetch(LIVE_URL, { method: 'POST', redirect: 'error', signal: controller.signal, headers: { authorization: `Bearer ${process.env.SANDBASE_API_KEY}`, 'content-type': 'application/json' }, body });
    if (!response.ok) throw Object.assign(new Error(`provider HTTP ${response.status}`), { code: `UPSTREAM_HTTP_${response.status}` });
    const payload = await response.json(); const text = payload?.choices?.[0]?.message?.content;
    const usage = payload?.usage;
    if (typeof text !== 'string' || !text.trim()) throw Object.assign(new Error('provider returned missing answer'), { code: 'EMPTY_MODEL_TEXT' });
    if (!Number.isFinite(usage?.prompt_tokens) || usage.prompt_tokens < 0 || !Number.isFinite(usage?.completion_tokens) || usage.completion_tokens < 0) throw Object.assign(new Error('invalid pricing usage; spend halted'), { stopSpend: true });
    const costUsd = (usage.prompt_tokens * 0.03 + usage.completion_tokens * 0.13) / 1000000;
    if (costUsd > PER_CALL_USD) throw Object.assign(new Error('per-call pricing limit exceeded; spend halted'), { stopSpend: true });
    return { text: text.trim(), usage, costUsd, reservedCostUsd: costUsd, runId: payload.id ?? null };
  } catch (error) {
    if (error.name === 'AbortError') throw Object.assign(new Error('upstream request timed out'), { code: 'TIMEOUT' });
    throw error;
  } finally { clearTimeout(timer); }
}

export async function runShift({ smoke = false, live = false } = {}) {
  if (smoke === live) throw new Error('exactly one of --smoke or --live is required');
  if (live && !process.env.SANDBASE_API_KEY) throw new Error('--live requires parent SANDBASE_API_KEY');
  const dir = smoke ? await mkdtemp(join(tmpdir(), 'callout-shift-smoke-')) : LIVE_DIR;
  await mkdir(dir, { recursive: true });
  const statePath = join(dir, 'state.json');
  let state;
  try { state = JSON.parse(await readFile(statePath, 'utf8')); } catch (e) { if (e.code !== 'ENOENT') throw e; state = { startedAt: new Date().toISOString(), reservedCalls: 0, results: {}, label: smoke ? 'SMOKE TEST — synthetic only' : 'CallOut AI night run' }; await atomic(statePath, state); }
  state.partial ??= {};
  const server = createFixtureServer(); await new Promise(r => server.listen(0, '127.0.0.1', r));
  const home = await mkdtemp(join(dir, 'omega-home-'));
  const runStore = join(home, 'omega-runs.json');
  const started = Date.now();
  try {
    const cases = smoke ? buildCases().slice(0, 2) : buildCases();
    state.deferred ??= {}; state.stopSpend ??= false;
    if (state.stopSpend) throw new Error('spending is halted by a prior pricing anomaly');
    for (const c of cases) {
      if (state.results[c.index] || state.deferred[c.index]) continue;
      const due = new Date(state.startedAt).getTime() + c.elapsedSeconds * 1000;
      if (!smoke && Date.now() - due > 300000) { state.deferred[c.index] = { reason: 'slot missed; no catch-up burst', timestamp: new Date().toISOString() }; await atomic(statePath, state); await append(join(dir, 'events.jsonl'), { type: 'deferred', index: c.index, reason: 'slot missed; no catch-up burst' }); continue; }
      if (!smoke && Date.now() < due) await new Promise(resolveWait => setTimeout(resolveWait, due - Date.now()));
      const observation = await runFixtureCheck(server, c);
      const ownerPath = c.canonicalPath === '/owner/missing' ? '/owner/missing' : c.canonicalPath;
      const owner = c.role === 'owner' && c.method === 'GET' ? observation : await runFixtureCheck(server, { ...c, method: 'GET', role: 'owner', path: ownerPath });
      const full = { ...observation, ownerStatus: owner.status, ownerStatusEvidence: { role: 'owner', method: 'GET', status: owner.status } };
      const evidence = evidenceText(c, full);
      await append(join(dir, 'events.jsonl'), { type: 'fixture.evidence', label: state.label, index: c.index, elapsedSeconds: c.elapsedSeconds, evidence });
      const gateway = live ? { live: true, call: (messages, roundCase, role) => liveCall(messages, roundCase, role, dir, state) } : { live: false };
      let answers;
      try { answers = await omegaHandoff(c, full, state.partial[c.index], { home, runStore, gateway, label: state.label, persistReviewer: async output => { state.partial[c.index] = { output }; await atomic(statePath, state); } }); }
      catch (error) {
        if (error.stopSpend) { state.stopSpend = true; await atomic(statePath, state); throw error; }
        state.deferred[c.index] = { reason: 'agent job failed or ambiguous; no retry', code: /^[A-Z][A-Z0-9_]*$/.test(error.code ?? '') ? error.code : error.stopSpend ? 'PRICING_ANOMALY' : 'AGENT_JOB_FAILED', timestamp: new Date().toISOString() };
        await atomic(statePath, state);
        await append(join(dir, 'events.jsonl'), { type: 'deferred', index: c.index, reason: state.deferred[c.index].reason });
        continue;
      }
      await append(join(dir, 'events.jsonl'), { type: 'review.complete', index: c.index, answer: answers[0]?.answer ?? '', omegaRunIds: answers[0]?.omegaRunIds ?? [], providerResponseId: answers[0]?.providerResponseId ?? null, usage: answers[0]?.usage ?? null, reservedCostUsd: answers[0]?.reservedCostUsd ?? 0 });
      await append(join(dir, 'events.jsonl'), { type: 'advocate.complete', index: c.index, answer: answers[1]?.answer ?? '', omegaRunIds: answers[1]?.omegaRunIds ?? [], providerResponseId: answers[1]?.providerResponseId ?? null, usage: answers[1]?.usage ?? null, reservedCostUsd: answers[1]?.reservedCostUsd ?? 0 });
      state.results[c.index] = { case: c, evidence: full, answers, disagreement: answers[0]?.verdict !== answers[1]?.verdict, completedAt: new Date().toISOString() };
      delete state.partial[c.index];
      await atomic(statePath, state);
      await append(join(dir, 'events.jsonl'), { type: 'round.complete', index: c.index, disagreement: state.results[c.index].disagreement });
    }
    const expected = smoke ? 2 : 73;
    if (Object.keys(state.results).length + Object.keys(state.deferred).length === expected) { state.completedAt = new Date().toISOString(); state.morningReport = `Morning report — ${state.label}\nCompleted ${expected} rounds (${Object.keys(state.results).length} successful, ${Object.keys(state.deferred).length} deferred). Reserved upstream calls: ${state.reservedCalls}; reserved ceiling $${(state.reservedCalls * PER_CALL_USD).toFixed(5)}. Token usage is logged per answer; no unprovided price schedule is assumed. Findings, disagreements and durable IDs: see results and events.`; await atomic(statePath, state); await writeFile(join(dir, 'morning-report.txt'), state.morningReport); await writeFile(join(dir, 'COMPLETE'), state.completedAt); }
    console.log(`${state.label}: ${Object.keys(state.results).length} rounds stored in ${dir}; ${state.completedAt ? 'complete' : 'waiting for next scheduled slot'}.`);
    return state;
  } finally { await new Promise(r => server.close(r)); await rm(home, { recursive: true, force: true }); if (smoke) await rm(dir, { recursive: true, force: true }); }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const flags = process.argv.slice(2); const smoke = flags.includes('--smoke'); const live = flags.includes('--live');
  runShift({ smoke, live }).catch(error => { console.error(`Shift stopped safely: ${error.message}`); process.exitCode = 1; });
}
