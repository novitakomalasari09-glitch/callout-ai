# CallOut AI

A page can return HTTP 200 while the link a customer follows leads to a 404. CallOut AI uses two Omega agents to check automated website reviews against evidence from a local test site.

**[Download the interactive report](https://github.com/novitakomalasari09-glitch/callout-ai/raw/refs/heads/main/report/CallOut-AI.html)** and open it offline. Expand **Read both AI responses**, then compare cases 53 and 23 in the overnight report. There is no sign-in or model call when viewing this file.

## Verification for judges

The [recovery test](test/plug.test.js) stops the worker after it saves the reviewer’s answer. On restart, the test checks that the answer is unchanged and only the advocate runs.

`npm run audit` checks a synthetic website using scripted responses. [SonarQube Cloud](https://sonarcloud.io/summary/overall?id=novitakomalasari09-glitch_callout-ai&branch=main) checks the project code. Open the dashboard to see the current Quality Gate on `main`.

The repository includes both the HTML template and the standalone report, so their shared markup appears in the duplication count.

## What the evidence shows

| Experiment | Observation | What it establishes |
| --- | --- | --- |
| [Night 01](evidence/night-01.jsonl), 17 December 2026 in UTC+8 | 73 checks across 6 hours and 42 seconds. The agents agreed on 33 passes and 11 flags. Another 29 checks were deferred. | The earlier build recorded no reversal. A deferral requires follow-up. |
| [Two-step appeal](evidence/appeal.json), 18 December 2026 | The first agent saw only the initial 200 and returned PASS. The second also saw the linked destination return 404 and flagged the journey. | New evidence changed the decision in a separate controlled experiment. |
| [Recovery test](test/plug.test.js) | A worker stops after the reviewer checkpoint. The restarted workflow runs the advocate only. | The first answer survives the interruption in the offline test. |

The first run used Omega and Qwen3.7 Flash. The separate appeal used Omega with ChatGPT through Tirion. The original night used an earlier build. The current code includes the later checkpoint repair. The local fixture is synthetic. The report replays recorded results.

## Run the offline checks

Use Linux and Node.js 24 with npm. The installation downloads the pinned Omega runtime. The tests use local responses and require no model key.

```sh
npm ci --ignore-scripts --no-audit --no-fund
node --test --test-concurrency=1
```

- `npm run audit` runs a deterministic website audit. The scripted reversal illustrates the decision rule.
- `npm run smoke` runs two short rounds through Omega using scripted responses.
- `node --test test/plug.test.js` isolates the interruption and recovery test.
- [src/appeal.js](src/appeal.js) accepts a judge function and a checkpoint writer. The tests use an injected judge. The provider account used to record the appeal is deliberately external to the project.

## How decisions move between agents

Tirion was the primary coding tool. The [reviewer](omega/reviewer.omega.agent.json) checks an observation against a policy. The workflow saves the answer before the [advocate](omega/advocate.omega.agent.json) examines the claim. The [shift runner](shift.mjs) keeps per-role reservations and defers ambiguous cases. A successful network request does not guarantee a complete pair of verdicts.

The optional live mode calls a metered provider. Only use it with a private environment, a separate budget and current provider prices. Keep keys outside the repository. None of the commands above starts that mode.

## Reading the log

The [timestamped export](evidence/night-01.jsonl) preserves all 234 events in original order and UTC. It includes the timestamp, event type, slot index, synthetic HTTP observations, available verdict labels and disagreement flags. Provider identifiers, raw error text, billing details and private state were removed. The [timeline dataset](report/night01.public.json) groups the observations by slot. The 18 December appeal is kept separate.

## Credits

Created by Novita Komalasari for [Night Shift](https://www.wemakedevs.org/hackathons/nightshift). Original project code is under the [MIT License](LICENSE). The bundled Liberation fonts retain their SIL Open Font License and attribution in the standalone HTML. Omega is installed separately under its own license.
