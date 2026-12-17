// Adversarial red-team tests for tools/deploy_codes.ps1 (100% offline, fake wrangler shims only).
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const scriptPath = path.join(root, 'tools', 'deploy_codes.ps1');
const realCfg = fs.readFileSync(path.join(root, 'wrangler.jsonc'), 'utf8');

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

function runPs(args) {
  return new Promise((resolve, reject) => {
    const child = spawn('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', scriptPath, ...args], {
      cwd: root,
      stdio: ['ignore', 'pipe', 'pipe']
    });
    let stdout = '';
    let stderr = '';
    const timer = setTimeout(() => {
      try { child.kill('SIGKILL'); } catch {}
      reject(new Error('deploy_codes.ps1 timed out after 60s'));
    }, 60_000);
    child.stdout.on('data', c => { stdout += c.toString('utf8'); });
    child.stderr.on('data', c => { stderr += c.toString('utf8'); });
    child.on('error', err => { clearTimeout(timer); reject(err); });
    child.on('close', status => { clearTimeout(timer); resolve({ status, stdout, stderr }); });
  });
}

function writeFakeWrangler(filePath, stateFile, opts = {}) {
  const src = `
import fs from 'node:fs';
const stateFile = ${JSON.stringify(stateFile)};
const opts = ${JSON.stringify(opts)};
const args = process.argv.slice(2);
const readState = () => JSON.parse(fs.readFileSync(stateFile, 'utf8'));
const writeState = (s) => fs.writeFileSync(stateFile, JSON.stringify(s), 'utf8');
const st = readState();
st.calls.push(args);
writeState(st);

if (args[0] === '--version') { console.log('3.114.17-fake'); process.exit(0); }
if (args[0] === 'whoami') {
  const acct = opts.whoamiText || ('Account ID: ' + (opts.accountId || '8a257295c7290e884d1018b1a7403682'));
  console.log(acct);
  process.exit(0);
}
if (args[0] === 'kv' && args[1] === 'namespace' && args[2] === 'list') {
  console.log(JSON.stringify(st.namespaces || []));
  process.exit(0);
}
if (args[0] === 'kv' && args[1] === 'namespace' && args[2] === 'create') {
  const id = opts.kvId || 'a1b2c3d4e5f60718293a4b5c6d7e8f90';
  console.log('{ "binding": "CODES_KV", "id": "' + id + '" }');
  process.exit(0);
}
if (args[0] === 'secret' && args[1] === 'put') {
  const stdin = fs.readFileSync(0, 'utf8').trim();
  const cur = readState();
  cur.secret = stdin;
  writeState(cur);
  if (opts.failSecretWithEcho) {
    console.error('Upload error echoing secret: ' + stdin);
    process.exit(1);
  }
  console.log('Success! Uploaded secret ' + args[2]);
  process.exit(0);
}
if (args[0] === 'deploy') {
  if (opts.failDeployWithSecret) {
    const cur = readState();
    console.error('Deploy failed token=' + cur.secret);
    process.exit(1);
  }
  console.log('Uploaded verification-link-parser\\n' + (opts.workerUrl || 'https://verification-link-parser.demo.workers.dev'));
  process.exit(0);
}
if (args[0] === 'kv' && args[1] === 'key' && args[2] === 'put') {
  const key = args[3];
  const pIdx = args.indexOf('--path');
  const val = pIdx >= 0 ? fs.readFileSync(args[pIdx + 1], 'utf8') : '';
  const cur = readState();
  cur.kv[key] = val;
  writeState(cur);
  process.exit(0);
}
if (args[0] === 'kv' && args[1] === 'key' && args[2] === 'delete') {
  const key = args[3];
  const cur = readState();
  delete cur.kv[key];
  cur.deletedKeys.push(key);
  writeState(cur);
  process.exit(0);
}
process.exit(2);
`;
  fs.writeFileSync(filePath, src, 'utf8');
}

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'devloop-rt-deploy-'));
try {
  const stateFile = path.join(tmpDir, 'state.json');
  const initState = () => fs.writeFileSync(stateFile, JSON.stringify({ calls: [], namespaces: [], kv: {}, deletedKeys: [], secret: '' }), 'utf8');
  const fakeWrangler = path.join(tmpDir, 'fake-wrangler.mjs');
  initState();
  writeFakeWrangler(fakeWrangler, stateFile);

  const safeRaDir = path.join(tmpDir, 'ra_ignored');
  const safeCmDir = path.join(tmpDir, 'cm_ignored');
  fs.mkdirSync(safeRaDir, { recursive: true });
  fs.mkdirSync(safeCmDir, { recursive: true });
  const safeRaEnv = path.join(safeRaDir, '.env');
  const safeCmEnv = path.join(safeCmDir, '.env');

  // RT-DL-01: Tracked .env file (even when listed in .gitignore via `git add -f`) MUST be refused!
  const trackedRepo = path.join(tmpDir, 'tracked_repo');
  fs.mkdirSync(trackedRepo, { recursive: true });
  spawnSync('git', ['init', '-q'], { cwd: trackedRepo });
  spawnSync('git', ['config', 'user.email', 'test@example.com'], { cwd: trackedRepo });
  spawnSync('git', ['config', 'user.name', 'Test'], { cwd: trackedRepo });
  fs.writeFileSync(path.join(trackedRepo, '.gitignore'), '.env\n', 'utf8');
  const trackedEnv = path.join(trackedRepo, '.env');
  fs.writeFileSync(trackedEnv, 'OLD=1\n', 'utf8');
  spawnSync('git', ['add', '-f', '.env'], { cwd: trackedRepo });

  const cfg1 = path.join(tmpDir, 'cfg1.jsonc');
  fs.writeFileSync(cfg1, realCfg, 'utf8');
  const rTracked = await runPs(['-DryRun', '-ConfigPath', cfg1, '-RobotAppEnv', trackedEnv, '-ClipMakerEnv', trackedEnv, '-WranglerJs', fakeWrangler, '-SkipTests']);
  check('RT-DL-01 tracked .env refused even when listed in .gitignore', rTracked.status !== 0 && /tracked/i.test(rTracked.stdout + rTracked.stderr), rTracked.stdout + rTracked.stderr);

  // RT-DL-02a: Rogue non-workers.dev -WorkerUrl (exfil host) MUST be refused!
  const evilRes = await runPs([
    '-ConfigPath', cfg1,
    '-RobotAppEnv', safeRaEnv,
    '-ClipMakerEnv', safeCmEnv,
    '-WranglerJs', fakeWrangler,
    '-WorkerUrl', 'https://evil.attacker.example.com/steal',
    '-SkipTests',
    '-SkipGitIgnoreCheck',
    '-SkipSelfTest'
  ]);
  check('RT-DL-02a rogue non-workers.dev WorkerUrl refused', evilRes.status !== 0 && /valid/i.test(evilRes.stdout + evilRes.stderr), evilRes.stdout + evilRes.stderr);

  // RT-DL-02b: Token NEVER leaks in stdout/stderr even when an exception occurs after secret upload
  initState();
  const failWrangler = path.join(tmpDir, 'fail-wrangler.mjs');
  writeFakeWrangler(failWrangler, stateFile, { failDeployWithSecret: true });
  const rLeak = await runPs([
    '-ConfigPath', cfg1,
    '-RobotAppEnv', safeRaEnv,
    '-ClipMakerEnv', safeCmEnv,
    '-WranglerJs', failWrangler,
    '-SkipTests',
    '-SkipGitIgnoreCheck'
  ]);
  const stLeak = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
  const leakOut = (rLeak.stdout || '') + '\n' + (rLeak.stderr || '');
  check('RT-DL-02b token scrubbed from deploy failure output', rLeak.status !== 0 && stLeak.secret.length >= 32 && !leakOut.includes(stLeak.secret), 'TOKEN LEAKED!');

  // RT-DL-03a: ConvertFrom-Jsonc preserves ",}" and ",]" inside string literals without mutating values
  const cfgStringComma = path.join(tmpDir, 'cfg_str_comma.jsonc');
  fs.writeFileSync(
    cfgStringComma,
    realCfg.replace('"name": "verification-link-parser"', '"name": "worker,},]"'),
    'utf8'
  );
  const rStrComma = await runPs([
    '-DryRun', '-ConfigPath', cfgStringComma, '-ExpectedWorkerName', 'worker,},]',
    '-RobotAppEnv', safeRaEnv, '-ClipMakerEnv', safeCmEnv, '-WranglerJs', fakeWrangler, '-SkipTests', '-SkipGitIgnoreCheck'
  ]);
  check('RT-DL-03a ConvertFrom-Jsonc preserves literal ,} and ,] inside string values', rStrComma.status === 0, rStrComma.stdout + rStrComma.stderr);

  // RT-DL-03b: Set-CodesKvInWranglerJsonc handles reversed ("id" before "binding") without duplicating kv_namespaces
  const cfgRev = path.join(tmpDir, 'cfg_rev.jsonc');
  fs.writeFileSync(
    cfgRev,
    realCfg.replace('"keep_vars": true', '"keep_vars": true,\n  "kv_namespaces": [{ "id": "placeholder-old-id", "binding": "CODES_KV" }]'),
    'utf8'
  );
  initState();
  const kvId = '11223344556677889900aabbccddeeff';
  writeFakeWrangler(fakeWrangler, stateFile, { kvId, workerUrl: 'https://verification-link-parser.demo.workers.dev' });
  const rRev = await runPs([
    '-ConfigPath', cfgRev,
    '-RobotAppEnv', safeRaEnv,
    '-ClipMakerEnv', safeCmEnv,
    '-WranglerJs', fakeWrangler,
    '-SkipTests',
    '-SkipGitIgnoreCheck',
    '-SkipSelfTest'
  ]);
  const patchedRev = fs.readFileSync(cfgRev, 'utf8');
  const kvOccurrences = (patchedRev.match(/^(?![ \t]*\/\/).*"kv_namespaces"\s*:/gm) || []).length;
  check('RT-DL-03b reversed id/binding updated in-place without duplicate kv_namespaces', rRev.status === 0 && patchedRev.includes(kvId) && kvOccurrences === 1, `status=${rRev.status} count=${kvOccurrences}`);

  // RT-DL-03c: Set-CodesKvInWranglerJsonc handles `"keep_vars": true // inline comment`
  const cfgComment = path.join(tmpDir, 'cfg_comment.jsonc');
  fs.writeFileSync(
    cfgComment,
    realCfg.replace('"keep_vars": true', '"keep_vars": true // required by dashboard vars'),
    'utf8'
  );
  initState();
  const rComment = await runPs([
    '-ConfigPath', cfgComment,
    '-RobotAppEnv', safeRaEnv,
    '-ClipMakerEnv', safeCmEnv,
    '-WranglerJs', fakeWrangler,
    '-SkipTests',
    '-SkipGitIgnoreCheck',
    '-SkipSelfTest'
  ]);
  const patchedComment = fs.readFileSync(cfgComment, 'utf8');
  check('RT-DL-03c keep_vars with inline comment patches cleanly', rComment.status === 0 && patchedComment.includes(kvId), rComment.stdout + rComment.stderr);

  // RT-DL-04a: Invalid ExpectedAccountId format ("8a25" even if matching cfg) fails closed
  const cfgShortAcct = path.join(tmpDir, 'cfg_short_acct.jsonc');
  fs.writeFileSync(cfgShortAcct, realCfg.replace('8a257295c7290e884d1018b1a7403682', '8a25'), 'utf8');
  const rBadAcct = await runPs([
    '-DryRun',
    '-ConfigPath', cfgShortAcct,
    '-RobotAppEnv', safeRaEnv,
    '-ClipMakerEnv', safeCmEnv,
    '-WranglerJs', fakeWrangler,
    '-ExpectedAccountId', '8a25',
    '-SkipTests',
    '-SkipGitIgnoreCheck'
  ]);
  check('RT-DL-04a malformed short ExpectedAccountId rejected fail-closed', rBadAcct.status !== 0 && /32-hex/i.test(rBadAcct.stdout + rBadAcct.stderr), rBadAcct.stdout + rBadAcct.stderr);

  // RT-DL-04b: Self-test survives transient non-JSON 200 propagation glitch and missing code property without crashing
  let pollCalls = 0;
  const glitchServer = http.createServer((req, res) => {
    const auth = req.headers.authorization || '';
    const st = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
    if (auth !== `Bearer ${st.secret}`) {
      res.writeHead(401, { 'Content-Type': 'application/json' });
      res.end('{"error":"unauthorized"}');
      return;
    }
    const u = new URL(req.url, 'http://127.0.0.1');
    const alias = u.searchParams.get('to') || '';
    const raw = st.kv[`code:${alias}`];
    if (!raw) {
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end('{"error":"not_found"}');
      return;
    }
    pollCalls++;
    if (pollCalls === 1) {
      res.writeHead(200, { 'Content-Type': 'text/html' });
      res.end('<html>transient edge html</html>');
      return;
    }
    if (pollCalls === 2) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end('{"status":"warming"}');
      return;
    }
    const arr = JSON.parse(raw);
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(arr[0]));
  });
  await new Promise(resolve => glitchServer.listen(0, '127.0.0.1', resolve));
  try {
    const glitchUrl = `http://127.0.0.1:${glitchServer.address().port}`;
    initState();
    const cfgGlitch = path.join(tmpDir, 'cfg_glitch.jsonc');
    fs.writeFileSync(cfgGlitch, realCfg, 'utf8');
    writeFakeWrangler(fakeWrangler, stateFile, { kvId, workerUrl: glitchUrl });
    const rGlitch = await runPs([
      '-ConfigPath', cfgGlitch,
      '-RobotAppEnv', safeRaEnv,
      '-ClipMakerEnv', safeCmEnv,
      '-WranglerJs', fakeWrangler,
      '-SkipTests',
      '-SkipGitIgnoreCheck',
      '-AllowLoopbackUrl'
    ]);
    check('RT-DL-04b self-test survives non-JSON & missing-code 200 glitches and retries to pass', rGlitch.status === 0 && pollCalls === 3, `status=${rGlitch.status} polls=${pollCalls} ${rGlitch.stdout} ${rGlitch.stderr}`);
  } finally {
    glitchServer.close();
  }
} finally {
  fs.rmSync(tmpDir, { recursive: true, force: true });
}

console.log(`PASS: ${passed}  FAIL: ${failed}`);
process.exitCode = failed > 0 ? 1 : 0;
