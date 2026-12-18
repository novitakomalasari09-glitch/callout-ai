import assert from 'node:assert/strict';
import { execFile as execFileCallback } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import test from 'node:test';
import { checkAppeal } from '../src/appeal.js';

const execFile = promisify(execFileCallback);

async function runAppeal({ reviewer = 'PASS: HTTP 200', advocate = 'FLAG: destination returned HTTP 404' } = {}) {
  const events = [];
  const records = [];

  const result = await checkAppeal({
    judge: async (role) => {
      events.push(`${role}-judge`);
      if (role === 'reviewer') return reviewer;
      if (role === 'advocate') return advocate;
      throw new Error(`Unexpected role: ${role}`);
    },
    home: os.tmpdir(),
    runStore: path.join(os.tmpdir(), `appeal-${process.pid}.json`),
    save: async (name, value) => {
      events.push(`save-${name}`);
      records.push({ name, value });
    },
    handoff: async (_currentCase, _source, _unused, { gateway, persistReviewer }) => {
      const reviewerResult = await gateway.call([], _currentCase, 'reviewer');
      events.push('persist-reviewer');
      await persistReviewer({ answer: reviewerResult.text });
      const advocateResult = await gateway.call([], _currentCase, 'advocate');
      return [reviewerResult, advocateResult];
    },
  });

  return { result, events, records };
}

test('appeal uses the fixture, persists the reviewer before advocacy, and reverses on cited destination 404', async () => {
  const { result, events, records } = await runAppeal();

  assert.equal(result.source.status, 200);
  assert.equal(result.destination.status, 404);
  assert.match(result.answers.reviewer, /^PASS\b/);
  assert.match(result.answers.advocate, /^FLAG\b/);
  assert.equal(result.reversed, true);
  assert.deepEqual(result.records.map(item => item.text), [result.answers.reviewer, result.answers.advocate]);
  const promptFor = role => records.find(item => item.name === role + '-input').value.prompt;
  assert.doesNotMatch(promptFor('reviewer'), /404|missing/);
  assert.match(promptFor('advocate'), /404/);
  assert.ok(promptFor('advocate').includes(result.answers.reviewer));
  assert.deepEqual(events.filter((event) => event === 'persist-reviewer'), ['persist-reviewer']);
  assert.ok(events.indexOf('persist-reviewer') < events.indexOf('advocate-judge'));
  assert.ok(records.some(({ name }) => name === 'reviewer-input'));
  assert.ok(records.some(({ name }) => name === 'reviewer-output'));
  assert.ok(records.some(({ name }) => name === 'advocate-input'));
  assert.ok(records.some(({ name }) => name === 'advocate-output'));
});

test('appeal rejects an advocate call before reviewer persistence', async () => {
  await assert.rejects(
    checkAppeal({
      judge: async () => 'PASS: HTTP 200',
      home: os.tmpdir(),
      runStore: path.join(os.tmpdir(), `appeal-premature-${process.pid}.json`),
      save: async () => assert.fail('premature save'),
      handoff: async (_currentCase, _source, _unused, { gateway }) => {
        await gateway.call([], _currentCase, 'advocate');
      },
    }),
    /Unexpected handoff role: advocate/,
  );
});

test('a reversal requires the advocate to cite the destination status', async () => {
  const { result } = await runAppeal({ advocate: 'FLAG: the destination is broken' });

  assert.equal(result.destination.status, 404);
  assert.equal(result.reversed, false);
});

test('agreeing verdicts are not a reversal', async () => {
  const { result } = await runAppeal({ advocate: 'PASS: source HTTP 200; destination HTTP 404' });

  assert.equal(result.reversed, false);
});

test('omega demo runs offline by default in an isolated temporary environment', async () => {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), 'callout-omega-demo-'));
  const demoPath = fileURLToPath(new URL('../omega-demo.mjs', import.meta.url));
  const env = { PATH: process.env.PATH ?? '' };

  if (process.env.NODE_V8_COVERAGE !== undefined) {
    env.NODE_V8_COVERAGE = process.env.NODE_V8_COVERAGE;
  }

  try {
    const { stdout } = await execFile(process.execPath, [demoPath], {
      cwd: tempDir,
      env: {
        ...env,
        HOME: tempDir,
        TMPDIR: tempDir,
      },
      timeout: 120_000,
      maxBuffer: 1_000_000,
    });

    assert.match(stdout, /REVIEWER/i);
    assert.match(stdout, /ADVOCATE/i);
    assert.match(stdout, /synthetic fixture via local offline scripted gateway/i);
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});
