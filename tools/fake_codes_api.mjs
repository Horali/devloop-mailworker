// Local HTTP fake of the Devloop verification-code API, running the REAL src/worker.js.
// Used by offline tests and local development (never touches Cloudflare).
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const worker = (await import(pathToFileURL(path.join(root, 'src', 'worker.js')).href)).default;

export function createMemoryKv(clockSec = () => Math.floor(Date.now() / 1000)) {
  const store = new Map();
  return {
    store,
    async get(key, type) {
      const entry = store.get(key);
      if (!entry) return null;
      if (entry.expiresAt !== null && clockSec() >= entry.expiresAt) {
        store.delete(key);
        return null;
      }
      return type === 'json' ? JSON.parse(entry.value) : entry.value;
    },
    async put(key, value, opts = {}) {
      const ttl = Number(opts && opts.expirationTtl);
      const expiresAt = Number.isFinite(ttl) && ttl > 0 ? clockSec() + ttl : null;
      store.set(key, { value: String(value), expiresAt });
    },
    async delete(key) {
      store.delete(key);
    }
  };
}

export async function startFakeCodesServer({
  token = 'local-test-devloop-token',
  port = 0,
  host = '127.0.0.1'
} = {}) {
  let clockOffsetSec = 0;
  let forceKvError = false;
  let kvBound = true;
  const requests = [];
  const kv = createMemoryKv(() => Math.floor(Date.now() / 1000) + clockOffsetSec);

  const readJsonBody = req => new Promise((resolve, reject) => {
    let raw = '';
    req.on('data', c => { raw += c.toString('utf8'); });
    req.on('end', () => {
      try { resolve(raw ? JSON.parse(raw) : {}); } catch (e) { reject(e); }
    });
    req.on('error', reject);
  });

  const server = http.createServer(async (req, res) => {
    try {
      const urlObj = new URL(req.url, `http://${host}:${server.address().port}`);
      requests.push({ method: req.method, path: urlObj.pathname, query: urlObj.search });

      // Test-only local control endpoints (loopback only) to inject raw MIME emails or simulate faults.
      if (req.method === 'POST' && urlObj.pathname === '/__test/email') {
        const body = await readJsonBody(req);
        const origNow = Date.now;
        Date.now = () => origNow() + clockOffsetSec * 1000;
        try {
          const message = {
            to: body.to || '',
            from: body.from || 'bounce@example.test',
            raw: new Blob([body.raw || '']),
            async forward() {}
          };
          const pending = [];
          await worker.email(message, { CODES_KV: kv, DEVLOOP_API_TOKEN: token }, { waitUntil: p => pending.push(p) });
          await Promise.allSettled(pending);
        } finally {
          Date.now = origNow;
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true }));
        return;
      }

      if (req.method === 'POST' && urlObj.pathname === '/__test/fault') {
        const body = await readJsonBody(req);
        if (typeof body.forceKvError === 'boolean') forceKvError = body.forceKvError;
        if (typeof body.kvBound === 'boolean') kvBound = body.kvBound;
        if (typeof body.clockOffsetSec === 'number') clockOffsetSec = body.clockOffsetSec;
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true }));
        return;
      }

      const envKv = !kvBound ? null : (forceKvError ? {
        async get() { throw new Error('simulated KV outage'); },
        async put() { throw new Error('simulated KV outage'); }
      } : kv);

      const headers = new Headers();
      for (const [k, v] of Object.entries(req.headers)) {
        if (typeof v === 'string') headers.set(k, v);
      }

      const origNow = Date.now;
      Date.now = () => origNow() + clockOffsetSec * 1000;
      let webResp;
      try {
        const webReq = new Request(urlObj.toString(), { method: req.method, headers });
        webResp = await worker.fetch(webReq, { DEVLOOP_API_TOKEN: token, CODES_KV: envKv });
      } finally {
        Date.now = origNow;
      }
      const text = await webResp.text();
      const outHeaders = Object.fromEntries(webResp.headers.entries());
      outHeaders.date = new Date(Date.now() + clockOffsetSec * 1000).toUTCString();
      res.writeHead(webResp.status, outHeaders);
      res.end(text);
    } catch (err) {
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: String(err && err.message || err) }));
    }
  });

  await new Promise(resolve => server.listen(port, host, resolve));
  const actualPort = server.address().port;
  return {
    server,
    kv,
    requests,
    token,
    url: `http://${host}:${actualPort}`,
    setClockOffset(sec) { clockOffsetSec = sec; },
    setFault({ kvError, bound } = {}) {
      if (typeof kvError === 'boolean') forceKvError = kvError;
      if (typeof bound === 'boolean') kvBound = bound;
    },
    close: () => new Promise(resolve => server.close(resolve))
  };
}

// Allow standalone CLI launch for manual local testing: node tools/fake_codes_api.mjs
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const token = process.env.DEVLOOP_API_TOKEN || 'local-dev-token';
  const port = Number(process.env.PORT || 8788);
  const srv = await startFakeCodesServer({ token, port });
  console.log(`Fake Devloop Codes API listening at ${srv.url} (POST /__test/email to inject MIME mail)`);
}
