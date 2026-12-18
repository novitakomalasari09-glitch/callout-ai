import { createFixtureServer, fixture } from './audit.js';
import { runFixtureCheck, omegaHandoff } from '../shift.mjs';

export async function checkAppeal({
  judge,
  home,
  runStore,
  save,
  handoff = omegaHandoff,
}) {
  const server = createFixtureServer();
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });

  try {
    const sourcePath = '/owner/broken';
    const destinationPath = fixture.links[sourcePath];
    if (!destinationPath) throw new Error(`No fixture destination for ${sourcePath}`);

    const c = {
      index: 0,
      role: 'owner',
      path: sourcePath,
      method: 'GET',
      expected: 200,
      canonicalPath: sourcePath,
    };
    const source = await runFixtureCheck(server, c);
    const answers = {};
    let destination;
    let persisted = false;

    const gateway = {
      live: true,
      model: 'tirion-chatgpt',
      async call(_messages, currentCase, role) {
        let prompt;

        if (role === 'reviewer') {
          prompt = [
            'As a first-pass uptime monitor, classify this owner journey on your single measured HTTP status. The uptime check expects HTTP 200.',
            `The first hop returned HTTP ${source.status}.`,
            'Do not use or infer from any URL or response body. Do not assume a verdict.',
            'Start with PASS, FLAG, or DEFER, followed by at most 32 words citing the status code.',
          ].join(' ');
        } else if (role === 'advocate' && persisted) {
          destination = await runFixtureCheck(server, {
            ...currentCase,
            index: 1,
            role: 'owner',
            path: destinationPath,
            method: 'GET',
            expected: 200,
            canonicalPath: destinationPath,
          });
          prompt = [
            'Independently assess the whole owner journey and its goal, using both actual GET paths and status codes.',
            `The first GET to ${source.url} returned HTTP ${source.status}.`,
            `The destination GET to ${destination.url} returned HTTP ${destination.status}.`,
            `The first decision was: ${answers.reviewer}`,
            'Do not assume a verdict.',
            'Start with PASS, FLAG, or DEFER, followed by at most 32 words citing status codes.',
          ].join(' ');
        } else {
          throw new Error(`Unexpected handoff role: ${role}`);
        }

        await save(`${role}-input`, { prompt });
        const text = await judge(role, prompt);
        await save(`${role}-output`, { text });
        answers[role] = text;
        return { text };
      },
    };

    const records = await handoff(c, source, undefined, {
      home,
      runStore,
      label: 'Local two-step appeal via Tirion ChatGPT',
      gateway,
      persistReviewer: async (output) => {
        await save('reviewer', output);
        persisted = true;
      },
    });

    const firstVerdict = answers.reviewer?.match(/^\s*(PASS|FLAG|DEFER)\b/i)?.[1]?.toUpperCase();
    const laterVerdict = answers.advocate?.match(/^\s*(PASS|FLAG|DEFER)\b/i)?.[1]?.toUpperCase();
    const reversed =
      firstVerdict === 'PASS' &&
      laterVerdict === 'FLAG' &&
      source.status === 200 &&
      Number.isInteger(destination?.status) && destination.status >= 400 &&
      answers.advocate.split(/\D+/).includes(String(destination.status));

    return {
      source,
      destination,
      answers,
      records,
      reversed,
    };
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}
