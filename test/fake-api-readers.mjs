// Tests tools/fake_codes_api.mjs (running real src/worker.js over HTTP) directly and against RobotApp + ClipMaker readers.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { startFakeCodesServer } from '../tools/fake_codes_api.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const projectsDir = path.resolve(root, '..');

let passed = 0;
let failed = 0;

function check(name, cond, detail = '') {
  if (cond) {
    passed++;
    console.log(`PASS  ${name}`);
  } else {
    failed++;
    console.log(`FAIL  ${name}${detail ? ' — ' + detail : ''}`);
  }
}

function runCmd(exe, args, cwd) {
  return new Promise((resolve, reject) => {
    const child = spawn(exe, args, { cwd, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    const timer = setTimeout(() => {
      try { child.kill('SIGKILL'); } catch {}
      reject(new Error(`command timed out: ${exe}`));
    }, 30_000);
    child.stdout.on('data', c => { stdout += c.toString('utf8'); });
    child.stderr.on('data', c => { stderr += c.toString('utf8'); });
    child.on('error', e => { clearTimeout(timer); reject(e); });
    child.on('close', status => { clearTimeout(timer); resolve({ status, stdout, stderr }); });
  });
}

const token = 'fake_api_integration_token_9876543210abc';
const srv = await startFakeCodesServer({ token });
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'devloop-fake-api-'));

try {
  const alias = 'pine.valley31@devloop.store';
  const envFile = path.join(tmpDir, '.env');
  fs.writeFileSync(envFile, `DEVLOOP_API_URL=${srv.url}\nDEVLOOP_API_TOKEN=${token}\n`, 'utf8');

  // 1. Direct HTTP contract on real src/worker.js via fake_codes_api.mjs
  const r401 = await fetch(`${srv.url}/code?to=${encodeURIComponent(alias)}`, {
    headers: { Authorization: 'Bearer wrong-token' }
  });
  check('FakeAPI/01 wrong token returns HTTP 401', r401.status === 401, `got ${r401.status}`);

  const r404 = await fetch(`${srv.url}/code?to=${encodeURIComponent(alias)}`, {
    headers: { Authorization: `Bearer ${token}` }
  });
  check('FakeAPI/02 empty alias returns HTTP 404', r404.status === 404, `got ${r404.status}`);

  // Inject real TikTok and Instagram MIME emails into worker.email()
  const ttMime = [
    'From: TikTok <no-reply@tiktokmail.com>',
    `To: ${alias}`,
    'Subject: 482917 is your verification code',
    'Content-Type: text/plain; charset=utf-8',
    '',
    'Your TikTok verification code is 482917. It expires in 10 minutes.'
  ].join('\r\n');
  const igMime = [
    'From: Instagram <security@mail.instagram.com>',
    `To: ${alias}`,
    'Subject: 059214 is your Instagram code',
    'Content-Type: text/plain; charset=utf-8',
    '',
    'Enter 059 214 to confirm your Instagram account.'
  ].join('\r\n');

  const inj1 = await fetch(`${srv.url}/__test/email`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ to: alias, from: 'bounce@tiktokmail.com', raw: ttMime })
  });
  const inj2 = await fetch(`${srv.url}/__test/email`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ to: alias, from: 'bounce@mail.instagram.com', raw: igMime })
  });
  check('FakeAPI/03 real worker.email() ingests TikTok and Instagram MIME mails', inj1.status === 200 && inj2.status === 200);

  const rTT = await fetch(`${srv.url}/code?to=${encodeURIComponent(alias)}&since=0&sender=tiktok`, {
    headers: { Authorization: `Bearer ${token}` }
  });
  const bodyTT = await rTT.json();
  check('FakeAPI/04 GET /code?sender=tiktok returns exact 6-digit TikTok code', rTT.status === 200 && bodyTT.code === '482917', JSON.stringify(bodyTT));

  const rIG = await fetch(`${srv.url}/code?to=${encodeURIComponent(alias)}&since=0&sender=instagram`, {
    headers: { Authorization: `Bearer ${token}` }
  });
  const bodyIG = await rIG.json();
  check('FakeAPI/05 GET /code?sender=instagram returns exact leading-zero Instagram code', rIG.status === 200 && bodyIG.code === '059214', JSON.stringify(bodyIG));

  // 2. Drive real RobotApp DevloopCodeReader + real ClipMaker DevloopCodeReader against this live local server
  const pyExe = path.join(projectsDir, 'ClipMaker', '.venv', 'Scripts', 'python.exe');
  const raWorktree = path.join(projectsDir, 'RobotApp-devloop-codes');
  const cmWorktree = path.join(projectsDir, 'ClipMaker-devloop-codes');

  if (fs.existsSync(pyExe) && fs.existsSync(path.join(raWorktree, 'robotapp', 'login', 'devloop.py'))) {
    const pyCode = [
      'import json, sys',
      'from pathlib import Path',
      `sys.path.insert(0, ${JSON.stringify(raWorktree)})`,
      'from robotapp.login.devloop import DevloopCodeReader',
      'DevloopCodeReader._CONSUMED_CODES.clear()',
      'DevloopCodeReader._SNAPSHOT_SINCE.clear()',
      `tt = DevloopCodeReader.poll_fresh_code(email=${JSON.stringify(alias)}, app="tiktok", since=0, wait_s=5.0, env_file=Path(${JSON.stringify(envFile)}))`,
      `ig = DevloopCodeReader.poll_fresh_code(email=${JSON.stringify(alias)}, app="instagram", since=0, wait_s=5.0, env_file=Path(${JSON.stringify(envFile)}))`,
      'print(json.dumps({"tt": tt, "ig": ig}))'
    ].join('\n');
    const res = await runCmd(pyExe, ['-c', pyCode], raWorktree);
    let parsed = {};
    try { parsed = JSON.parse((res.stdout || '').trim().split(/\r?\n/).pop() || '{}'); } catch {}
    check('FakeAPI/06 real RobotApp DevloopCodeReader reads TikTok + Instagram codes via .env', res.status === 0 && parsed.tt === '482917' && parsed.ig === '059214', res.stdout + res.stderr);
  }

  if (fs.existsSync(pyExe) && fs.existsSync(path.join(cmWorktree, 'email_flow', 'mail_reader.py'))) {
    const pyCode = [
      'import asyncio, json, sys',
      'from pathlib import Path',
      `sys.path.insert(0, ${JSON.stringify(cmWorktree)})`,
      'from email_flow.mail_reader import DevloopCodeReader',
      'async def main():',
      `    r = DevloopCodeReader(${JSON.stringify(alias)}, poll_s=0.05, env_file=Path(${JSON.stringify(envFile)}))`,
      '    try:',
      '        r._since = 0',
      '        tt = await r.poll_fresh_code("tiktok", timeout_s=5.0)',
      '        ig = await r.poll_fresh_code("instagram", timeout_s=5.0)',
      '        print(json.dumps({"tt": tt, "ig": ig}))',
      '    finally:',
      '        await r.close()',
      'asyncio.run(main())'
    ].join('\n');
    const res = await runCmd(pyExe, ['-c', pyCode], cmWorktree);
    let parsed = {};
    try { parsed = JSON.parse((res.stdout || '').trim().split(/\r?\n/).pop() || '{}'); } catch {}
    check('FakeAPI/07 real ClipMaker DevloopCodeReader reads TikTok + Instagram codes via .env', res.status === 0 && parsed.tt === '482917' && parsed.ig === '059214', res.stdout + res.stderr);
  }

  // 3. TTL expiry after +601s returns 404
  srv.setClockOffset(601);
  const rExp = await fetch(`${srv.url}/code?to=${encodeURIComponent(alias)}&since=0&sender=tiktok`, {
    headers: { Authorization: `Bearer ${token}` }
  });
  check('FakeAPI/08 code expires after 600s TTL -> HTTP 404', rExp.status === 404, `got ${rExp.status}`);

  // 4. KV outage returns 503
  srv.setClockOffset(0);
  srv.setFault({ kvError: true });
  const r503 = await fetch(`${srv.url}/code?to=${encodeURIComponent(alias)}`, {
    headers: { Authorization: `Bearer ${token}` }
  });
  check('FakeAPI/09 KV outage returns HTTP 503', r503.status === 503, `got ${r503.status}`);
} finally {
  await srv.close();
  fs.rmSync(tmpDir, { recursive: true, force: true });
}

console.log(`PASS: ${passed}  FAIL: ${failed}`);
process.exitCode = failed > 0 ? 1 : 0;
