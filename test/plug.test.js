import test from 'node:test';
import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { mkdtemp, mkdir, readFile, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { omegaHandoff } from '../shift.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const fixture = { index: 0, path: '/synthetic/private', method: 'GET', role: 'guest', expected: 403, canonicalPath: '/synthetic/private' };
const observation = { status: 403, ownerStatus: 200, url: '/synthetic/private' };
const label = 'SYNTHETIC OFFLINE CRASH TEST';

if (process.argv[2] === '--reviewer-worker') {
  const [home, runStore, checkpoint] = process.argv.slice(3);
  await omegaHandoff(fixture, observation, undefined, {
    home, runStore, gateway: { live: false }, label,
    persistReviewer: async output => {
      await writeFile(checkpoint, JSON.stringify({ output }));
      process.send({ checkpointed: true });
      await new Promise(() => {});
    },
  });
} else {
  test('offline Omega crash after reviewer checkpoint resumes advocate only', async t => {
    const root = await mkdtemp(join(tmpdir(), 'callout-omega-plug-'));
    const home = join(root, 'home');
    const runStore = join(root, 'omega-runs.json');
    const checkpoint = join(root, 'reviewer-checkpoint.json');
    await mkdir(home);
    let child;
    let timer;
    try {
      const executableDir = dirname(process.execPath);
      child = fork(fileURLToPath(import.meta.url), ['--reviewer-worker', home, runStore, checkpoint], {
        cwd: home, env: { PATH: `${executableDir}:/usr/bin:/bin`, HOME: home }, stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
      });
      const message = await new Promise((resolveMessage, reject) => {
        timer = setTimeout(() => reject(new Error('Timed out waiting for durable reviewer checkpoint')), 90000);
        child.once('error', reject);
        child.once('message', resolveMessage);
        child.once('exit', (code, signal) => reject(new Error(`Worker exited before checkpoint (code=${code}, signal=${signal})`)));
      });
      clearTimeout(timer);
      assert.deepEqual(message, { checkpointed: true });
      child.kill('SIGKILL');
      const exit = await new Promise(resolveExit => child.once('exit', (code, signal) => resolveExit({ code, signal })));
      assert.equal(exit.signal, 'SIGKILL');

      const prior = JSON.parse(await readFile(checkpoint, 'utf8'));
      assert.equal(prior.output.role, 'reviewer');
      assert.match(prior.output.answer, /^(PASS|FLAG|DEFER)\b/i);
      const resumedRoles = [];
      const answers = await omegaHandoff(fixture, observation, prior, {
        home, runStore, gateway: { live: false, afterAnswer: role => resumedRoles.push(role) }, label,
      });
      assert.equal(answers.filter(answer => answer.role === 'reviewer').length, 1);
      assert.equal(answers[0].role, 'reviewer');
      assert.equal(answers[0].answer, prior.output.answer);
      assert.equal((prior.output.omegaRunIds ?? []).length, 1);
      assert.deepEqual(answers[0].omegaRunIds, prior.output.omegaRunIds);
      assert.deepEqual(resumedRoles, ['advocate']);
      const durableIds = answers.flatMap(answer => answer.omegaRunIds ?? []);
      if (durableIds.length > 1) assert.equal(new Set(durableIds).size, durableIds.length);
      assert(answers.every(answer => answer.usage == null && answer.providerResponseId == null && answer.reservedCostUsd === 0));
      assert.equal(await readFile(runStore, 'utf8').then(() => true, () => false), true);
      t.diagnostic('Offline synthetic crash/resume passed; checkpoint durable, reviewer preserved, advocate resumed, paid usage absent.');
    } catch (error) {
      t.diagnostic(`Offline synthetic crash/resume failed: ${String(error.message).replace(/[^\w .,:;()/-]/g, '?')}`);
      throw error;
    } finally {
      clearTimeout(timer);
      if (child && child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
      await rm(root, { recursive: true, force: true });
    }
  });
}
