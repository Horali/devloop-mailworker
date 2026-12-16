// End-to-end offline tests for tools/deploy_codes.ps1 (dry-run, mocked live deploy + real src/worker.js self-test, safety guards).
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const scriptPath = path.join(root, 'tools', 'deploy_codes.ps1');
const workerPath = path.join(root, 'src', 'worker.js');
const worker = (await import(pathToFileURL(workerPath).href)).default;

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
      reject(new Error('deploy_codes.ps1 timed out after 90s'));
    }, 90_000);
    child.stdout.on('data', chunk => { stdout += chunk.toString('utf8'); });
    child.stderr.on('data', chunk => { stderr += chunk.toString('utf8'); });
    child.on('error', err => { clearTimeout(timer); reject(err); });
    child.on('close', status => { clearTimeout(timer); resolve({ status, stdout, stderr }); });
  });
}

// Local HTTP server hosting the REAL src/worker.js fetch() backed by shared state JSON file.
function startRealWorkerHttpServer(stateFile) {
  const readState = () => JSON.parse(fs.readFileSync(stateFile, 'utf8'));
  const server = http.createServer(async (req, res) => {
    try {
      const state = readState();
      const kv = {
        async get(key, type) {
          const entry = state.kv[key];
          if (!entry) return null;
          if (type === 'json') return JSON.parse(entry.value);
          return entry.value;
        },
        async put(key, value) {
          const cur = readState();
          cur.kv[key] = { value };
          fs.writeFileSync(stateFile, JSON.stringify(cur), 'utf8');
        }
      };
      const env = {
        DEVLOOP_API_TOKEN: state.secret || '',
        CODES_KV: state.deployed ? kv : null
      };
      const fullUrl = `http://127.0.0.1:${server.address().port}${req.url}`;
      const headers = new Headers();
      for (const [k, v] of Object.entries(req.headers)) {
        if (typeof v === 'string') headers.set(k, v);
      }
      const webReq = new Request(fullUrl, { method: req.method, headers });
      const webResp = await worker.fetch(webReq, env);
      const body = await webResp.text();
      res.writeHead(webResp.status, Object.fromEntries(webResp.headers.entries()));
      res.end(body);
    } catch (err) {
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: String(err) }));
    }
  });
  return new Promise(resolve => {
    server.listen(0, '127.0.0.1', () => resolve(server));
  });
}

// Writes a fake wrangler.js shim that records every invocation and updates the shared state JSON.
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

if (args[0] === '--version') {
  console.log('3.114.17-fake');
  process.exit(0);
}
if (args[0] === 'whoami') {
  if (opts.unauthed) {
    console.log('You are not authenticated. Please run \`wrangler login\`.');
    process.exit(0);
  }
  const acct = opts.accountId || '8a257295c7290e884d1018b1a7403682';
  console.log('\\x1b[32mAccount ID\\x1b[0m: ' + acct);
  process.exit(0);
}
if (args[0] === 'kv' && args[1] === 'namespace' && args[2] === 'list') {
  console.log(JSON.stringify(st.namespaces || []));
  process.exit(0);
}
if (args[0] === 'kv' && args[1] === 'namespace' && args[2] === 'create') {
  const id = opts.kvId || '11223344556677889900aabbccddeeff';
  const cur = readState();
  cur.namespaces.push({ id, title: 'verification-link-parser-' + args[3] });
  writeState(cur);
  console.log('Add the following to your configuration file:\\n\\x1b[36m{ "binding": "' + args[3] + '", "id": "' + id + '" }\\x1b[0m');
  process.exit(0);
}
if (args[0] === 'secret' && args[1] === 'put') {
  const stdin = fs.readFileSync(0, 'utf8').trim();
  const cur = readState();
  cur.secret = stdin;
  cur.secretName = args[2];
  writeState(cur);
  console.log('Success! Uploaded secret ' + args[2]);
  process.exit(0);
}
if (args[0] === 'deploy') {
  const cur = readState();
  cur.deployed = true;
  writeState(cur);
  console.log('Uploaded verification-link-parser\\n\\x1b[32m' + opts.workerUrl + '\\x1b[0m\\nCurrent Version ID: 12345678-1234-1234-1234-123456789abc');
  process.exit(0);
}
if (args[0] === 'kv' && args[1] === 'key' && args[2] === 'put') {
  const key = args[3];
  const pIdx = args.indexOf('--path');
  const val = pIdx >= 0 ? fs.readFileSync(args[pIdx + 1], 'utf8') : (args[4] || '');
  const cur = readState();
  cur.kv[key] = { value: val };
  writeState(cur);
  console.log('Writing the contents to the key "' + key + '"');
  process.exit(0);
}
if (args[0] === 'kv' && args[1] === 'key' && args[2] === 'delete') {
  const key = args[3];
  const cur = readState();
  delete cur.kv[key];
  cur.deletedKeys.push(key);
  writeState(cur);
  console.log('Deleting the key "' + key + '"');
  process.exit(0);
}
console.error('Unhandled fake wrangler args:', args);
process.exit(2);
`;
  fs.writeFileSync(filePath, src, 'utf8');
}

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'devloop-deploy-test-'));
try {
  // 1. Real repo DryRun (SkipTests so we don't recursively invoke run-all.mjs)
  const beforeRealCfg = fs.readFileSync(path.join(root, 'wrangler.jsonc'), 'utf8');
  const dryRes = await runPs(['-DryRun', '-SkipTests']);
  const afterRealCfg = fs.readFileSync(path.join(root, 'wrangler.jsonc'), 'utf8');
  check('Deploy/01 -DryRun succeeds on real repo without login', dryRes.status === 0 && /DRY RUN PASSED/.test(dryRes.stdout), dryRes.stdout + dryRes.stderr);
  check('Deploy/02 -DryRun leaves real wrangler.jsonc untouched', beforeRealCfg === afterRealCfg);

  // 2. Full mocked live deploy + real src/worker.js HTTP self-test
  const stateFile = path.join(tmpDir, 'state.json');
  const cfgCopy = path.join(tmpDir, 'wrangler.jsonc');
  const fakeWrangler = path.join(tmpDir, 'fake-wrangler.mjs');
  const raEnv = path.join(tmpDir, 'robotapp', '.env');
  const cmEnv = path.join(tmpDir, 'clipmaker', '.env');
  fs.mkdirSync(path.dirname(raEnv), { recursive: true });
  fs.mkdirSync(path.dirname(cmEnv), { recursive: true });
  fs.writeFileSync(cfgCopy, beforeRealCfg, 'utf8');
  fs.writeFileSync(raEnv, 'EXISTING_ROBOT_KEY=keep_robot_123\n', 'utf8');
  fs.writeFileSync(cmEnv, 'EXISTING_CLIP_KEY=keep_clip_456\nDEVLOOP_API_TOKEN=old_tok\nDEVLOOP_API_TOKEN=dup_tok\n', 'utf8');
  fs.writeFileSync(stateFile, JSON.stringify({ calls: [], namespaces: [], kv: {}, deletedKeys: [], secret: '', deployed: false }), 'utf8');

  const server = await startRealWorkerHttpServer(stateFile);
  const workerUrl = `http://127.0.0.1:${server.address().port}`;
  const kvId = 'a1b2c3d4e5f60718293a4b5c6d7e8f90';
  writeFakeWrangler(fakeWrangler, stateFile, { workerUrl, kvId });

  try {
    const liveRes = await runPs([
      '-ConfigPath', cfgCopy,
      '-RobotAppEnv', raEnv,
      '-ClipMakerEnv', cmEnv,
      '-WranglerJs', fakeWrangler,
      '-SkipTests',
      '-SkipGitIgnoreCheck',
      '-AllowLoopbackUrl'
    ]);
    const combined = (liveRes.stdout || '') + '\n' + (liveRes.stderr || '');
    const st = JSON.parse(fs.readFileSync(stateFile, 'utf8'));

    check('Deploy/03 live mocked deploy + real worker.js self-test exits 0', liveRes.status === 0, combined);
    check('Deploy/04 DEVLOOP_API_TOKEN uploaded via stdin (43-char random base64url)', /^[A-Za-z0-9_-]{43}$/.test(st.secret) && st.secretName === 'DEVLOOP_API_TOKEN', `len=${st.secret.length}`);
    check('Deploy/05 generated token NEVER appears in stdout/stderr', st.secret.length >= 32 && !combined.includes(st.secret), 'TOKEN LEAKED IN OUTPUT!');
    check('Deploy/06 generated token NEVER appears in wrangler argv', st.secret.length >= 32 && !JSON.stringify(st.calls).includes(st.secret), 'TOKEN LEAKED IN ARGV!');

    const patchedCfg = fs.readFileSync(cfgCopy, 'utf8');
    check('Deploy/07 wrangler.jsonc patched with CODES_KV id and keeps keep_vars=true', patchedCfg.includes(`"id": "${kvId}"`) && patchedCfg.includes('"keep_vars": true'));

    const raText = fs.readFileSync(raEnv, 'utf8');
    const cmText = fs.readFileSync(cmEnv, 'utf8');
    check('Deploy/08 RobotApp .env preserves existing vars and writes URL + token', raText.includes('EXISTING_ROBOT_KEY=keep_robot_123') && raText.includes(`DEVLOOP_API_URL=${workerUrl}`) && raText.includes(`DEVLOOP_API_TOKEN=${st.secret}`));
    const cmTokCount = (cmText.match(/^DEVLOOP_API_TOKEN=/gm) || []).length;
    check('Deploy/09 ClipMaker .env preserves existing vars, writes URL + token, deduplicates', cmText.includes('EXISTING_CLIP_KEY=keep_clip_456') && cmText.includes(`DEVLOOP_API_URL=${workerUrl}`) && cmText.includes(`DEVLOOP_API_TOKEN=${st.secret}`) && cmTokCount === 1, `cmTokCount=${cmTokCount}`);
    check('Deploy/10 self-test verified 401 -> 404 -> 200 and cleaned up temporary KV key', st.deletedKeys.length === 1 && Object.keys(st.kv).length === 0, JSON.stringify({ deleted: st.deletedKeys, remaining: Object.keys(st.kv) }));

    // 3. Second run is idempotent: reuses existing CODES_KV id without calling kv namespace create again
    const prevCreateCount = st.calls.filter(c => c[0] === 'kv' && c[2] === 'create').length;
    const rerunRes = await runPs([
      '-ConfigPath', cfgCopy,
      '-RobotAppEnv', raEnv,
      '-ClipMakerEnv', cmEnv,
      '-WranglerJs', fakeWrangler,
      '-SkipTests',
      '-SkipGitIgnoreCheck',
      '-AllowLoopbackUrl'
    ]);
    const st2 = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
    const nextCreateCount = st2.calls.filter(c => c[0] === 'kv' && c[2] === 'create').length;
    check('Deploy/11 second run reuses CODES_KV id from wrangler.jsonc', rerunRes.status === 0 && prevCreateCount === 1 && nextCreateCount === 1, `creates=${prevCreateCount}->${nextCreateCount}`);
  } finally {
    server.close();
  }

  // 4. Safety guards
  // 4a. Unauthenticated live mode fails cleanly without modifying wrangler.jsonc
  const unauthShim = path.join(tmpDir, 'unauth-wrangler.mjs');
  const unauthState = path.join(tmpDir, 'unauth-state.json');
  const unauthCfg = path.join(tmpDir, 'unauth-wrangler.jsonc');
  fs.writeFileSync(unauthCfg, beforeRealCfg, 'utf8');
  fs.writeFileSync(unauthState, JSON.stringify({ calls: [], namespaces: [], kv: {}, deletedKeys: [] }), 'utf8');
  writeFakeWrangler(unauthShim, unauthState, { unauthed: true });
  const unauthRes = await runPs(['-ConfigPath', unauthCfg, '-RobotAppEnv', raEnv, '-ClipMakerEnv', cmEnv, '-WranglerJs', unauthShim, '-SkipTests', '-SkipGitIgnoreCheck']);
  check('Deploy/12 unauthenticated live run fails closed and tells user to run wrangler login', unauthRes.status !== 0 && /npx wrangler login/.test(unauthRes.stdout + unauthRes.stderr) && fs.readFileSync(unauthCfg, 'utf8') === beforeRealCfg);

  // 4b. Wrong Cloudflare account ID refuses deploy
  const wrongAcctShim = path.join(tmpDir, 'wrongacct-wrangler.mjs');
  writeFakeWrangler(wrongAcctShim, unauthState, { accountId: '00000000000000000000000000000000' });
  const wrongAcctRes = await runPs(['-ConfigPath', unauthCfg, '-RobotAppEnv', raEnv, '-ClipMakerEnv', cmEnv, '-WranglerJs', wrongAcctShim, '-SkipTests', '-SkipGitIgnoreCheck']);
  check('Deploy/13 wrong Cloudflare account ID refuses deploy', wrongAcctRes.status !== 0 && /expected account ID/i.test(wrongAcctRes.stdout + wrongAcctRes.stderr));

  // 4c. Missing keep_vars=true refuses even in -DryRun
  const badCfg = path.join(tmpDir, 'bad-wrangler.jsonc');
  fs.writeFileSync(badCfg, beforeRealCfg.replace('"keep_vars": true', '"keep_vars": false'), 'utf8');
  const badCfgRes = await runPs(['-DryRun', '-ConfigPath', badCfg, '-RobotAppEnv', raEnv, '-ClipMakerEnv', cmEnv, '-WranglerJs', fakeWrangler, '-SkipTests', '-SkipGitIgnoreCheck']);
  check('Deploy/14 keep_vars=false is rejected even in -DryRun', badCfgRes.status !== 0 && /keep_vars/i.test(badCfgRes.stdout + badCfgRes.stderr));

  // 4d. Non-gitignored .env path refuses (without -SkipGitIgnoreCheck)
  const nonGitRes = await runPs(['-DryRun', '-ConfigPath', unauthCfg, '-RobotAppEnv', raEnv, '-ClipMakerEnv', cmEnv, '-WranglerJs', fakeWrangler, '-SkipTests']);
  check('Deploy/15 non-gitignored .env target is refused', nonGitRes.status !== 0 && /NOT gitignored/i.test(nonGitRes.stdout + nonGitRes.stderr));
} finally {
  fs.rmSync(tmpDir, { recursive: true, force: true });
}

console.log(`PASS: ${passed}  FAIL: ${failed}`);
process.exitCode = failed > 0 ? 1 : 0;
