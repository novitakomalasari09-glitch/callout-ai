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
const LIVE_DIR = resolve(APP, 'runs/night-04');
const PILOT_DIR = resolve(APP, 'runs/verdict-pilot');
const PILOT_INDICES = [28, 29, 55];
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

function comparison(c, observation) {
  const destination = observation.destination;
  const observed = [observation.status], expected = [c.expected];
  if (destination) {
    observed.push(destination.status);
    expected.push(200);
  }
  return {
    fact: `Observed HTTP ${observed.join('/')}, expected ${expected.join('/')}.`,
    observed: observed.join('/'), expected: expected.join('/'),
    matches: observed.every((value, i) => value === expected[i])
  };
}

export function scriptedAssessment(c, observation) {
  const { fact, matches } = comparison(c, observation);
  return `${matches ? 'PASS' : 'FLAG'} ${fact}`;
}

// Only the full form counts as a model citation of the numeric evidence.
// Never supply a verdict on behalf of a model that did not give one.
const decisionLine = /^(PASS|FLAG)\s+observed\s+(\d{3}(?:\/\d{3})?)\s+expected\s+(\d{3}(?:\/\d{3})?)\.?$/i;
function checkDecision(text, evidence, fail) {
  const line = text.trim();
  if (line.length > 96 || /[\r\n]/.test(line)) fail('INVALID_LINE', 'answer');
  if (/^(PASS|FLAG)$/i.test(line)) {
    const codes = /^[1-5]\d{2}(?:\/[1-5]\d{2})?$/;
    if (typeof evidence?.observed !== 'string' || typeof evidence?.expected !== 'string' ||
        !codes.test(evidence.observed) || !codes.test(evidence.expected) ||
        evidence.observed.length !== evidence.expected.length) fail('MISSING_EVIDENCE', 'answer');
    if ((line.toUpperCase() === 'PASS') !== (evidence.observed === evidence.expected))
      fail('CONTRADICTORY_VERDICT', 'answer');
    return 'label-only';
  }
  const match = decisionLine.exec(line);
  if (!match) fail('INVALID_FACT_FORMAT', 'answer');
  const [, label, observed, expected] = match;
  if (evidence && (observed !== evidence.observed || expected !== evidence.expected))
    fail('EVIDENCE_MISMATCH', 'answer');
  if ((label.toUpperCase() === 'PASS') !== (observed === expected))
    fail('CONTRADICTORY_VERDICT', 'answer');
  return 'model-cited';
}

function providerId(value) {
  return typeof value === 'string' && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(value) ? value : null;
}

function verdictOf(answer) {
  const reject = code => { throw Object.assign(new Error(code), { code }); };
  if (typeof answer !== 'string' || !answer.trim()) reject('EMPTY_MODEL_TEXT');
  const match = answer.trim().match(/^(PASS|FLAG|DEFER)\b/i);
  if (!match || answer.match(/\b(?:PASS|FLAG|DEFER)\b/gi).length !== 1) reject('UNPARSEABLE_VERDICT');
  const verdict = match[1].toUpperCase();
  if (verdict === 'DEFER') reject('DEFER_VERDICT');
  return verdict;
}

export async function omegaHandoff(c, observation, prior, { home, runStore, gateway, label, server, runAgent = execFile, persistReviewer = async () => {} }) {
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
    const { observed, expected } = comparison(c, observation);
    const activeMessages = [{ role: 'user', content: [
      callRole, 'Compare HTTP codes. PASS if all match, FLAG for any mismatch, DEFER if unknown.',
      observation.destination ? 'Order: initial/destination.' : 'Initial request.',
      callRole === 'advocate' ? 'Check independently. Prior label: ' + outputs[0]?.verdict + '.' : '',
      'Output one plain line. Replace LABEL with your decision. No other text.',
      `LABEL observed ${observed} expected ${expected}`
    ].join('\n') }];
    if (gateway.live) {
      try {
        const payload = await gateway.call(activeMessages, c, callRole, { observed, expected });
        const text = payload.text;
        const wire = body.stream ? `data: ${JSON.stringify({ choices: [{ delta: { content: text }, index: 0 }] })}\n\ndata: [DONE]\n\n` : JSON.stringify({ choices: [{ message: { role: 'assistant', content: text }, finish_reason: 'stop', index: 0 }], usage: payload.usage });
        return { stream: Boolean(body.stream), wire, text, payload };
      } catch (err) { slot.failure = err; if (err.stopSpend) pricingAnomaly = err; throw err; }
    } else {
      const text = scriptedAssessment(c, observation);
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
      let stage = 'fixture';
      try {
        if (i && server && c.role === 'owner' && c.method === 'GET' && c.canonicalPath === '/owner/broken') {
          const path = fixture.links[c.canonicalPath];
          if (!path) throw new Error('missing fixture link');
          observation.destination = await runFixtureCheck(server, { ...c, path, canonicalPath: path });
        }
        stage = 'agent';
        const spec = resolve(APP, `omega/${role}.omega.agent.json`);
        const input = JSON.stringify({ label, case: c, evidence: comparison(c, observation).fact, priorAnswer: i ? clip(reviewer) : undefined });
        let stdout;
        try { ({ stdout } = await runAgent(resolve(APP, 'node_modules/.bin/omega'), ['run', '--spec', spec, '--backend', 'gateway', '--model', gateway.model ?? MODEL, '--input', input, '--no-mcp', '--no-learned-skills', '--no-route-policy', '--durable', '--run-store', runStore, '--retries', '0'], { cwd: home, env: envFor(role), timeout: 120000, maxBuffer: 1000000 })); }
        catch (err) {
          const slot = slots.get(role);
          await slot.promise?.catch(() => {});
          throw pricingAnomaly ?? slot.failure ?? err;
        }
        const roleState = slots.get(role);
        if (roleState?.failure || !roleState?.response) throw pricingAnomaly ?? roleState?.failure ?? Object.assign(new Error('missing provider response'), { code: 'MISSING_MODEL_RESPONSE' });
        stage = 'answer';
        const answer = stdout.split('Durable run:')[0].trim();
        if (roleState.response.payload && answer !== roleState.response.text.trim())
          throw Object.assign(new Error('AGENT_OUTPUT_CHANGED'), { code: 'AGENT_OUTPUT_CHANGED' });
        const verdict = verdictOf(answer);
        const responsePayload = slots.get(role)?.response;
        const output = { role, answer, verdict,
          decisionFormat: responsePayload?.payload?.decisionFormat ?? (gateway.live ? 'unspecified' : 'scripted'),
          omegaRunIds: stdout.match(/durable_run_[a-f0-9-]+/ig) ?? [], providerResponseId: responsePayload?.payload?.runId ?? null, usage: responsePayload?.payload?.usage ?? null, reservedCostUsd: responsePayload?.payload?.reservedCostUsd ?? 0 };
        stage = 'checkpoint';
        outputs.push(output);
        if (role === 'reviewer') { reviewer = answer; await persistReviewer(output); }
        await gateway.afterAnswer?.(role, output);
      } catch (error) {
        const payload = slots.get(role)?.response?.payload;
        error.role = role;
        error.stage ??= slots.get(role)?.failure ? 'provider' : stage;
        error.providerResponseId ??= providerId(payload?.runId);
        error.usage ??= payload?.usage;
        error.finishReason ??= payload?.finishReason;
        throw error;
      }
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

export function requestBody(messages) {
  const body = JSON.stringify({ model: MODEL, messages, max_tokens: 3584, stream: false });
  if (Buffer.byteLength(body, 'utf8') > 1900) throw new Error('upstream request exceeds 1900 bytes');
  return body;
}

function safeUsage(raw) {
  const clean = Object.fromEntries(['prompt_tokens', 'completion_tokens', 'total_tokens']
    .filter(key => Number.isSafeInteger(raw?.[key]) && raw[key] >= 0)
    .map(key => [key, raw[key]]));
  const reasoning = raw?.completion_tokens_details?.reasoning_tokens;
  if (Number.isSafeInteger(reasoning) && reasoning >= 0 && reasoning <= clean.completion_tokens) {
    clean.completion_tokens_details = { reasoning_tokens: reasoning };
  }
  return clean;
}

function safeFinish(value) {
  return ['missing', 'stop', 'length', 'content_filter', 'tool_calls', 'function_call'].includes(value)
    ? value : value == null ? 'missing' : 'unknown';
}

export function validateCompletion(payload, role, evidence) {
  const usage = safeUsage(payload?.usage);
  const choice = payload?.choices?.[0];
  const finishReason = safeFinish(choice?.finish_reason);
  const runId = providerId(payload?.id);
  const text = choice?.message?.content;
  const fail = (code, stage, stopSpend = false) => {
    const contentBytes = typeof text === 'string' ? Buffer.byteLength(text) : null;
    throw Object.assign(new Error(code), { code, role, stage, usage, finishReason, stopSpend,
      providerResponseId: runId, contentBytes });
  };
  const { prompt_tokens: prompt, completion_tokens: completion } = usage;
  if (prompt == null || completion == null ||
      (payload.usage.total_tokens !== undefined && usage.total_tokens !== prompt + completion))
    fail('INVALID_USAGE', 'pricing', true);
  const costUsd = (prompt * 3 + completion * 13) / 100000000;
  if (costUsd > PER_CALL_USD) fail('PRICING_ANOMALY', 'pricing', true);
  if (finishReason !== 'stop') fail(finishReason === 'length' ? 'OUTPUT_LIMIT' : 'INVALID_FINISH', 'finish');
  if (!Array.isArray(payload.choices) || payload.choices.length !== 1) fail('UNPARSEABLE_VERDICT', 'answer');
  if (choice.message?.tool_calls != null || choice.message?.function_call != null || choice.message?.refusal)
    fail('UNEXPECTED_ACTION', 'answer');
  try { verdictOf(text); } catch (error) { fail(error.code, 'answer'); }
  const decisionFormat = checkDecision(text, evidence, fail);
  return { text: text.trim(), decisionFormat, usage, finishReason, costUsd, reservedCostUsd: costUsd, runId };
}

async function liveCall(messages, c, role, dir, state, evidence) {
  if (!evidence?.observed || !evidence?.expected) throw new Error('missing HTTP comparison');
  const body = requestBody([{ role: 'system', content: 'Use only supplied synthetic HTTP observations. No tools or external access. Follow the exact single-line format.' }, ...messages]);
  if (dir === PILOT_DIR && (!PILOT_INDICES.includes(c.index) || state.reservedCalls >= 6))
    throw Object.assign(new Error('pilot limit reached'), { stopSpend: true });
  if (!withinBudget(state.reservedCalls + 1)) throw Object.assign(new Error('hard spend cap exceeded'), { stopSpend: true });
  await reserveUpstreamCall(dir, c.index, role);
  state.reservedCalls++;
  await atomic(join(dir, 'state.json'), state);
  const controller = new AbortController(); const timer = setTimeout(() => controller.abort(), 65000);
  try {
    const response = await fetch(LIVE_URL, { method: 'POST', redirect: 'error', signal: controller.signal, headers: { authorization: `Bearer ${process.env.SANDBASE_API_KEY}`, 'content-type': 'application/json' }, body });
    if (!response.ok) throw Object.assign(new Error(`provider HTTP ${response.status}`), { code: `UPSTREAM_HTTP_${response.status}` });
    return validateCompletion(await response.json(), role, evidence);
  } catch (error) {
    if (error.stage) throw error;
    const code = error.name === 'AbortError' ? 'TIMEOUT' : error.code ?? 'UPSTREAM_FAILURE';
    throw Object.assign(new Error(code), { code, stage: 'provider', stopSpend: true });
  } finally { clearTimeout(timer); }
}

export function deferredRecord(error, evidence) {
  const code = /^[A-Z][A-Z0-9_]{0,63}$/.test(error.code ?? '') ? error.code :
    error.stopSpend ? 'PRICING_ANOMALY' : 'AGENT_JOB_FAILED';
  return {
    role: error.role, stage: error.stage, usage: safeUsage(error.usage),
    finishReason: safeFinish(error.finishReason), evidence,
    providerResponseId: providerId(error.providerResponseId),
    contentBytes: Number.isSafeInteger(error.contentBytes) && error.contentBytes >= 0 ? error.contentBytes : null,
    reason: 'agent job failed or ambiguous; no retry', code, timestamp: new Date().toISOString()
  };
}

export function pilotCases() {
  return buildCases().filter(c => PILOT_INDICES.includes(c.index)).map(c => ({ ...c, elapsedSeconds: 0 }));
}

export async function runShift({ smoke = false, live = false, pilot = false } = {}) {
  if (pilot && !live) throw new Error('pilot requires explicit live mode');
  if (smoke === live) throw new Error('exactly one of --smoke or --live is required');
  if (live && !process.env.SANDBASE_API_KEY) throw new Error('--live requires parent SANDBASE_API_KEY');
  const dir = smoke ? await mkdtemp(join(tmpdir(), 'callout-shift-smoke-')) : pilot ? PILOT_DIR : LIVE_DIR;
  if (pilot) {
    await mkdir(dirname(dir), { recursive: true });
    await mkdir(dir); // A second pilot must never resume or bill another attempt.
  } else await mkdir(dir, { recursive: true });
  const statePath = join(dir, 'state.json');
  let state;
  try { state = JSON.parse(await readFile(statePath, 'utf8')); } catch (e) { if (e.code !== 'ENOENT') throw e; state = { startedAt: new Date().toISOString(), reservedCalls: 0, results: {}, label: smoke ? 'SMOKE TEST — synthetic only' : pilot ? 'Targeted pilot (separate from overnight runs)' : 'CallOut AI night run' }; await atomic(statePath, state); }
  state.partial ??= {};
  const server = createFixtureServer(); await new Promise(r => server.listen(0, '127.0.0.1', r));
  const home = await mkdtemp(join(dir, 'omega-home-'));
  const runStore = join(home, 'omega-runs.json');
  try {
    const scheduled = buildCases();
    const cases = pilot ? pilotCases() : smoke ? [scheduled[0], scheduled.find(c => c.path === '/owner/broken' && c.method === 'GET' && c.role === 'owner')] : scheduled;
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
      const gateway = live ? { live: true, call: (messages, roundCase, role, evidence) => liveCall(messages, roundCase, role, dir, state, evidence) } : { live: false };
      let answers;
      try { answers = await omegaHandoff(c, full, state.partial[c.index], { home, runStore, gateway, server, label: state.label, persistReviewer: async output => { state.partial[c.index] = { output }; await atomic(statePath, state); } }); }
      catch (error) {
        if (error.stopSpend) state.stopSpend = true;
        state.deferred[c.index] = deferredRecord(error, full);
        await atomic(statePath, state);
        await append(join(dir, 'events.jsonl'), { type: 'deferred', index: c.index, ...state.deferred[c.index] });
        if (error.stopSpend) throw Object.assign(new Error('spending halted after upstream failure'), state.deferred[c.index], { stopSpend: true });
        continue;
      }
      for (const output of answers) {
        const type = output.role === 'reviewer' ? 'review.complete' : 'advocate.complete';
        await append(join(dir, 'events.jsonl'), { type, index: c.index, ...output });
      }
      const bothCited = answers.length === 2 && answers.every(a => a.decisionFormat === 'model-cited');
      state.results[c.index] = { case: c, evidence: full, answers, bothCited,
        disagreement: answers[0]?.verdict !== answers[1]?.verdict, completedAt: new Date().toISOString() };
      delete state.partial[c.index];
      await atomic(statePath, state);
      await append(join(dir, 'events.jsonl'), { type: 'round.complete', index: c.index, disagreement: state.results[c.index].disagreement });
    }
    const expected = cases.length;
    const pairs = Object.values(state.results);
    const pending = Object.keys(state.deferred).length;
    if (pairs.length + pending === expected) {
      state.completedAt = new Date().toISOString();
      const cited = pairs.filter(r => r.bothCited).length;
      const brief = pairs.filter(r => r.answers.some(a => a.decisionFormat === 'label-only')).length;
      state.morningReport = [
        `Morning report — ${state.label}`,
        `${expected} rounds, ${pairs.length} decision pairs, ${pending} deferred.`,
        smoke ? 'Scripted responses only.' :
          `${cited} pairs cited HTTP evidence in both answers. ${brief} pairs included a label without a citation.`,
        `Reserved calls ${state.reservedCalls}, ceiling $${(state.reservedCalls * PER_CALL_USD).toFixed(5)}.`,
        'Compare provider receipts with usage before reporting actual spend.'
      ].join('\n');
      await atomic(statePath, state);
      await writeFile(join(dir, 'morning-report.txt'), state.morningReport);
      await writeFile(join(dir, 'COMPLETE'), state.completedAt);
    }
    console.log(`${state.label}: ${Object.keys(state.results).length} rounds stored in ${dir}; ${state.completedAt ? 'complete' : 'waiting for next scheduled slot'}.`);
    return state;
  } finally { await new Promise(r => server.close(r)); await rm(home, { recursive: true, force: true }); if (smoke) await rm(dir, { recursive: true, force: true }); }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const flags = process.argv.slice(2); const smoke = flags.includes('--smoke'); const live = flags.includes('--live');
  if (flags.some(flag => !['--smoke', '--live', '--pilot'].includes(flag))) throw new Error('unknown shift option');
  runShift({ smoke, live, pilot: flags.includes('--pilot') }).catch(error => { console.error(`Shift stopped safely: ${error.message}`); process.exitCode = 1; });
}
