// Runs all worker test scripts and aggregates PASS/FAIL counts.
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const workerArg = process.argv[2] || 'src/worker.js';

const scripts = [
  { name: 'moonton-code', file: 'test/moonton-code.mjs', kind: 'moonton' },
  { name: 'messages', file: 'test/messages.mjs', kind: 'messages' },
  { name: 'replay-40', file: 'test/replay-40.mjs', kind: 'replay' },
  { name: 'deploy-script', file: 'test/deploy-script.mjs', kind: 'replay' },
  { name: 'redteam-deploy', file: 'test/redteam-deploy.mjs', kind: 'replay' },
  { name: 'fake-api-readers', file: 'test/fake-api-readers.mjs', kind: 'replay' }
];

let totalPass = 0;
let totalFail = 0;
let anyFailed = false;

for (const s of scripts) {
  const res = spawnSync(process.execPath, ['--no-warnings', s.file, workerArg], {
    cwd: root,
    encoding: 'utf8'
  });
  const out = (res.stdout || '') + (res.stderr || '');
  process.stdout.write(`===== ${s.name} =====\n${out}\n`);

  let pass = 0;
  let fail = 0;
  let scriptFailed = res.status !== 0;

  if (s.kind === 'replay') {
    const m = out.match(/PASS: (\d+)\s+FAIL: (\d+)/);
    if (m) {
      pass = Number(m[1]);
      fail = Number(m[2]);
    } else {
      fail++;
      scriptFailed = true;
    }
  } else if (s.kind === 'moonton') {
    for (const line of out.split(/\r?\n/)) {
      if (/^PASS\s/.test(line)) pass++;
      else if (/^FAIL\s/.test(line)) fail++;
    }
    if (!/all passed/.test(out) || /^\d+ failed/m.test(out)) scriptFailed = true;
  } else {
    // messages.mjs prints one "--- <case>" block per scenario.
    const sections = out.match(/^---\s/gm);
    pass = sections ? sections.length : 0;
    if (/^FAIL\s/m.test(out)) {
      fail++;
      scriptFailed = true;
    }
    if (/Worker error/i.test(out)) {
      fail++;
      scriptFailed = true;
    }
    if (pass === 0) scriptFailed = true;
  }

  if (scriptFailed) anyFailed = true;
  totalPass += pass;
  totalFail += fail;
  process.stdout.write(`----- ${s.name}: PASS ${pass}  FAIL ${fail}  exit ${res.status}\n\n`);
}

process.stdout.write(`TOTAL PASS: ${totalPass}  FAIL: ${totalFail}\n`);
process.exitCode = anyFailed || totalFail > 0 ? 1 : 0;
