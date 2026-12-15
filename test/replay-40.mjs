// Deterministic replay suite: 51 fake emails + worker.fetch() API tests + main parity.
// Usage: node --no-warnings test/replay-40.mjs [src/worker.js]
import { pathToFileURL, fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';
import { writeFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const workerPath = path.resolve(process.cwd(), process.argv[2] || 'src/worker.js');
const worker = (await import(pathToFileURL(workerPath).href)).default;

const realNow = Date.now;
let virtualNow = Date.UTC(2026, 11, 2, 3, 4, 5);
Date.now = () => virtualNow;

console.log = () => {};
console.error = () => {};

let pass = 0;
let fail = 0;

function check(name, ok, detail = '') {
  if (ok) {
    pass++;
    process.stdout.write(`PASS  ${name}\n`);
  } else {
    fail++;
    process.stdout.write(`FAIL  ${name}${detail ? ' -- ' + detail : ''}\n`);
  }
}

// ---------- in-memory KV with virtual-clock TTL ----------
function makeKV() {
  const map = new Map();
  const puts = [];
  return {
    map,
    puts,
    async get(key, type) {
      const rec = map.get(key);
      if (!rec) return null;
      if (Date.now() >= rec.expiresAt) {
        map.delete(key);
        return null;
      }
      if (type === 'json') {
        try { return JSON.parse(rec.value); } catch { return null; }
      }
      return rec.value;
    },
    async put(key, value, opts = {}) {
      const ttl = typeof opts.expirationTtl === 'number' ? opts.expirationTtl : null;
      const rec = {
        value: String(value),
        expirationTtl: ttl,
        expiresAt: ttl === null ? Infinity : Date.now() + ttl * 1000
      };
      map.set(key, rec);
      puts.push({ key, ttl, value: rec.value });
    }
  };
}

// ---------- network capture ----------
const net = { discord: [], urls: [] };
globalThis.fetch = async (url, opts = {}) => {
  const s = String(url);
  if (s.startsWith('https://discord.test')) {
    net.discord.push(JSON.parse(opts.body).content);
    return new Response('ok');
  }
  net.urls.push(s);
  return new Response('<html>ok</html>', { status: 200 });
};

async function deliver(w, env, { to, from, raw }) {
  net.discord = [];
  net.urls = [];
  const waits = [];
  const forwarded = [];
  await w.email(
    { to, from, raw: new Response(raw).body, forward: async a => { forwarded.push(a); } },
    env,
    { waitUntil: p => waits.push(p) }
  );
  await Promise.all(waits);
  return { discord: [...net.discord], urls: [...net.urls], forwarded };
}

function mail({ from, to = 'user@devloop.store', subject, body, contentType = 'text/html; charset=utf-8', headers = '' }) {
  return `From: ${from}\r\nTo: ${to}\r\nSubject: ${subject}\r\n${headers}Content-Type: ${contentType}\r\n\r\n${body}`;
}

function b64(s) { return Buffer.from(s, 'utf8').toString('base64'); }

function storedCode(kv, alias) {
  const key = `code:${alias.toLowerCase()}`;
  const rec = kv.map.get(key);
  if (!rec) return { rec: null, arr: null };
  let arr = null;
  try { arr = JSON.parse(rec.value); } catch {}
  return { rec, arr };
}

function keysAre(obj, expected) {
  if (!obj || typeof obj !== 'object') return false;
  return JSON.stringify(Object.keys(obj).sort()) === JSON.stringify([...expected].sort());
}

// ============================================================
// 1) TikTok emails (14)
// ============================================================
const tiktokCases = [
  {
    name: 'TikTok/01 EN HTML subject leads code',
    sender: 'noreply@account.tiktok.com',
    subject: '482913 is your TikTok verification code',
    body: '<p>Enter this code to verify your email. It expires in 5 minutes.</p>',
    expect: '482913'
  },
  {
    name: 'TikTok/02 EN plain text spaced code',
    sender: 'noreply@account.tiktok.com',
    subject: 'Your TikTok code',
    body: 'Your TikTok verification code is 123 456. Do not share it.',
    contentType: 'text/plain; charset=utf-8',
    expect: '123456'
  },
  {
    name: 'TikTok/03 ID subject code',
    sender: 'noreply@account.tiktok.com',
    subject: 'Kode verifikasi TikTok Anda: 654321',
    body: '<p>Masukkan kode ini untuk memverifikasi email Anda.</p>',
    expect: '654321'
  },
  {
    name: 'TikTok/04 ID body spaced code',
    sender: 'noreply@account.tiktok.com',
    subject: 'Verifikasi TikTok',
    body: '<p>Kode verifikasi Anda adalah 789 012. Jangan bagikan kode ini.</p>',
    expect: '789012'
  },
  {
    name: 'TikTok/05 leading-zero code',
    sender: 'noreply@account.tiktok.com',
    subject: 'Your TikTok verification code',
    body: '<p style="font-size:30px"><b>048213</b></p><p>This is your verification code.</p>',
    expect: '048213'
  },
  {
    name: 'TikTok/06 sender no-reply@tiktokmail.com spaced',
    sender: 'no-reply@tiktokmail.com',
    subject: '123 456 is your TikTok code',
    body: '<p>Use this code to finish signing in.</p>',
    expect: '123456'
  },
  {
    name: 'TikTok/07 sender noreply@sns.tiktokv.com',
    sender: 'noreply@sns.tiktokv.com',
    subject: 'TikTok verification',
    body: '<p>Your login verification code is 338822.</p>',
    expect: '338822'
  },
  {
    name: 'TikTok/08 quoted-printable HTML soft break',
    sender: 'noreply@account.tiktok.com',
    subject: 'Your TikTok verification code',
    raw: mail({
      from: 'TikTok <noreply@account.tiktok.com>',
      subject: 'Your TikTok verification code',
      body: '<p>Your verification code is <b>991=\r\n144</b></p>',
      headers: 'Content-Transfer-Encoding: quoted-printable\r\n'
    }),
    expect: '991144'
  },
  {
    name: 'TikTok/09 base64 HTML',
    sender: 'noreply@account.tiktok.com',
    subject: 'Your TikTok code',
    raw: mail({
      from: 'TikTok <noreply@account.tiktok.com>',
      subject: 'Your TikTok code',
      body: b64('<p>Your TikTok verification code is 556677</p>'),
      headers: 'Content-Transfer-Encoding: base64\r\n'
    }),
    expect: '556677'
  },
  {
    name: 'TikTok/10 multipart/alternative QP + base64',
    sender: 'noreply@account.tiktok.com',
    subject: 'TikTok verification code',
    raw: (() => {
      const b = '----devloop-tk-mp-1';
      return `From: TikTok <noreply@account.tiktok.com>\r\nTo: user@devloop.store\r\nSubject: TikTok verification code\r\n` +
        `Content-Type: multipart/alternative; boundary="${b}"\r\n\r\n` +
        `--${b}\r\nContent-Type: text/plain; charset=utf-8\r\nContent-Transfer-Encoding: quoted-printable\r\n\r\n` +
        `Kode verifikasi TikTok Anda: 771 122\r\n` +
        `--${b}\r\nContent-Type: text/html; charset=utf-8\r\nContent-Transfer-Encoding: base64\r\n\r\n` +
        `${b64('<p>Kode verifikasi TikTok Anda: <b>771 122</b></p>')}\r\n` +
        `--${b}--\r\n`;
    })(),
    expect: '771122'
  },
  {
    name: 'TikTok/11 verification link only (0 auto-clicks)',
    sender: 'noreply@account.tiktok.com',
    subject: 'Verify your email for TikTok',
    body: '<p>Please verify your email address.</p><a href="https://www.tiktok.com/verify/email?token=abc123&confirm=1">Verify email</a>',
    expect: null
  },
  {
    name: 'TikTok/12 confirm link only with digits in URL (0 auto-clicks)',
    sender: 'noreply@account.tiktok.com',
    subject: 'Confirm your TikTok email',
    body: '<p>Confirm your email:</p><a href="https://www.tiktok.com/confirm_email?code=889900">Confirm</a>',
    expect: null
  },
  {
    name: 'TikTok/13 subject "code is N"',
    sender: 'noreply@account.tiktok.com',
    subject: 'Your TikTok code is 246810',
    body: '<p>Use it within 10 minutes.</p>',
    expect: '246810'
  },
  {
    name: 'TikTok/14 ID HTML keamanan',
    sender: 'noreply@account.tiktok.com',
    subject: 'Kode keamanan TikTok',
    body: '<p>Kode verifikasi Anda: <b>135790</b></p>',
    expect: '135790'
  }
];

for (const c of tiktokCases) {
  const kv = makeKV();
  const env = { DISCORD_WEBHOOK_URL: 'https://discord.test/hook', CODES_KV: kv };
  const raw = c.raw || mail({
    from: `TikTok <${c.sender}>`,
    to: 'user@devloop.store',
    subject: c.subject,
    body: c.body,
    contentType: c.contentType
  });
  const res = await deliver(worker, env, { to: 'user@devloop.store', from: `bounce@${c.sender.split('@')[1]}`, raw });
  const post = res.discord.join('\n');
  const gotMatch = post.match(/Code: \*\*`(\d+)`\*\*/);
  const got = gotMatch ? gotMatch[1] : null;
  const noClicks = res.urls.length === 0 && !post.includes('Verification link clicked');
  let ok;
  let detail;
  if (c.expect) {
    const { rec, arr } = storedCode(kv, 'user@devloop.store');
    const item = arr && arr[arr.length - 1];
    const shapeOk = item && keysAre(item, ['alias', 'sender', 'code', 'time']) && !('body' in item) && !('subject' in item);
    const ttlOk = rec && rec.expirationTtl === 600;
    const senderOk = item && item.sender === c.sender;
    ok = got === c.expect && noClicks && shapeOk && ttlOk && senderOk;
    detail = `want ${c.expect}, got ${got}, clicks ${res.urls.length}, shape ${shapeOk}, ttl ${rec && rec.expirationTtl}, sender ${item && item.sender}`;
  } else {
    ok = got === null && noClicks && kv.map.size === 0;
    detail = `want no code, got ${got}, clicks ${res.urls.length}, kv ${kv.map.size}`;
  }
  check(c.name, ok, detail);
}

// ============================================================
// 2) Instagram emails (14)
// ============================================================
const igFooter = '<p>Instagram, 1601 Willow Road, Menlo Park, CA 94025</p>';
const igCases = [
  {
    name: 'Instagram/01 EN subject leads code + footer',
    sender: 'security@mail.instagram.com',
    subject: '123456 is your Instagram code',
    body: `<p>Enter this code to verify your account.</p>${igFooter}`,
    expect: '123456'
  },
  {
    name: 'Instagram/02 ID subject spaced code',
    sender: 'security@mail.instagram.com',
    subject: 'Kode Instagram Anda: 234 567',
    body: `<p>Gunakan kode ini untuk masuk.</p>${igFooter}`,
    expect: '234567'
  },
  {
    name: 'Instagram/03 ID body spaced code',
    sender: 'security@mail.instagram.com',
    subject: 'Keamanan Instagram',
    body: `<p>Kode verifikasi Instagram Anda adalah 345 678.</p>${igFooter}`,
    expect: '345678'
  },
  {
    name: 'Instagram/04 leading-zero code',
    sender: 'security@mail.instagram.com',
    subject: 'Your Instagram confirmation code',
    body: `<div>098765</div><p>This is your confirmation code.</p>${igFooter}`,
    expect: '098765'
  },
  {
    name: 'Instagram/05 footer trap after code',
    sender: 'security@mail.instagram.com',
    subject: 'Your Instagram code',
    body: `<p>Your verification code is 445566.</p>${igFooter}`,
    expect: '445566'
  },
  {
    name: 'Instagram/06 footer trap before code',
    sender: 'security@mail.instagram.com',
    subject: 'Your Instagram security code',
    body: `<p>© 2026 Instagram, 1601 Willow Road, Menlo Park, CA 94025</p><p>Your security code is 556677</p>`,
    expect: '556677'
  },
  {
    name: 'Instagram/07 plain text spaced code',
    sender: 'security@mail.instagram.com',
    subject: 'Instagram verification',
    body: '123 456 is your Instagram verification code.',
    contentType: 'text/plain; charset=utf-8',
    expect: '123456'
  },
  {
    name: 'Instagram/08 sender registration@facebookmail.com',
    sender: 'registration@facebookmail.com',
    subject: 'Confirm your email for Instagram',
    body: `<p>Use confirmation code 667788 to confirm your email.</p>${igFooter}`,
    expect: '667788'
  },
  {
    name: 'Instagram/09 base64 HTML ID',
    sender: 'security@mail.instagram.com',
    subject: 'Kode verifikasi Instagram',
    raw: mail({
      from: 'Instagram <security@mail.instagram.com>',
      subject: 'Kode verifikasi Instagram',
      body: b64('<p>Kode konfirmasi Anda: 778899</p>'),
      headers: 'Content-Transfer-Encoding: base64\r\n'
    }),
    expect: '778899'
  },
  {
    name: 'Instagram/10 quoted-printable HTML',
    sender: 'security@mail.instagram.com',
    subject: 'Your Instagram code',
    raw: mail({
      from: 'Instagram <security@mail.instagram.com>',
      subject: 'Your Instagram code',
      body: '<p>Security code: 889900</p>',
      headers: 'Content-Transfer-Encoding: quoted-printable\r\n'
    }),
    expect: '889900'
  },
  {
    name: 'Instagram/11 confirm_email link only (0 auto-clicks)',
    sender: 'security@mail.instagram.com',
    subject: 'Confirm your email on Instagram',
    body: '<p>Tap to confirm your email.</p><a href="https://www.instagram.com/accounts/confirm_email/ABC123/?nl=1">Confirm email</a>',
    expect: null
  },
  {
    name: 'Instagram/12 confirm_email link with digits only in URL (0 auto-clicks)',
    sender: 'security@mail.instagram.com',
    subject: 'Confirm your email on Instagram',
    body: '<a href="https://www.instagram.com/accounts/confirm_email/9988776655/">Confirm</a>',
    expect: null
  },
  {
    name: 'Instagram/13 ID security code',
    sender: 'security@mail.instagram.com',
    subject: 'Peringatan keamanan Instagram',
    body: `<p>Kode keamanan Anda adalah 909090.</p>${igFooter}`,
    expect: '909090'
  },
  {
    name: 'Instagram/14 EN body spaced code',
    sender: 'security@mail.instagram.com',
    subject: 'Your Instagram code',
    body: `<p>Use 112 233 as your Instagram verification code.</p>${igFooter}`,
    expect: '112233'
  }
];

for (const c of igCases) {
  const kv = makeKV();
  const env = { DISCORD_WEBHOOK_URL: 'https://discord.test/hook', CODES_KV: kv };
  const raw = c.raw || mail({
    from: `Instagram <${c.sender}>`,
    to: 'user@devloop.store',
    subject: c.subject,
    body: c.body,
    contentType: c.contentType
  });
  const res = await deliver(worker, env, { to: 'user@devloop.store', from: `bounce@mail.example`, raw });
  const post = res.discord.join('\n');
  const gotMatch = post.match(/Code: \*\*`(\d+)`\*\*/);
  const got = gotMatch ? gotMatch[1] : null;
  const noClicks = res.urls.length === 0 && !post.includes('Verification link clicked');
  let ok;
  let detail;
  if (c.expect) {
    const { rec, arr } = storedCode(kv, 'user@devloop.store');
    const item = arr && arr[arr.length - 1];
    const shapeOk = item && keysAre(item, ['alias', 'sender', 'code', 'time']) && !('body' in item) && !('subject' in item);
    const ttlOk = rec && rec.expirationTtl === 600;
    const senderOk = item && item.sender === c.sender;
    ok = got === c.expect && noClicks && shapeOk && ttlOk && senderOk;
    detail = `want ${c.expect}, got ${got}, clicks ${res.urls.length}, shape ${shapeOk}, ttl ${rec && rec.expirationTtl}, sender ${item && item.sender}`;
  } else {
    ok = got === null && noClicks && kv.map.size === 0;
    detail = `want no code, got ${got}, clicks ${res.urls.length}, kv ${kv.map.size}`;
  }
  check(c.name, ok, detail);
}

// ============================================================
// 3) MLBB / Moonton emails (9) + Instapaper/Heroku parity vs main
// ============================================================
function moontonHtml(who, code) {
  return `<html><head><title>Moonton</title></head><body>
<table><tr><td><img src="https://x.sendcloud.net/logo.png"></td></tr>
<tr><td><p>Dear <a href="mailto:${who}">${who}</a>,</p>
${code ? `<p>Verification code:</p><p style="font-size:32px"><b>${code}</b></p>` : '<p>This email address is not registered to a Moonton account. Please register first.</p>'}
<p>Someone tried to use Moonton Account Center to modify your account settings. If this was you, please use the code above to confirm your identity. The verification code is valid for 10 minutes.</p>
<p>Reason: Log in via email verification</p><p>Server time: 2026-08-25 06:08:49</p><p>IP address: 157.20.252.51</p>
<p style="color:red">Please note:</p><p style="color:red">No one can complete the process without this mail. If this wasn't you, please reset your password of your Moonton account.</p>
<img src="https://x.sendcloud.net/track/open2/1234567.gif"><a href="https://x.sendcloud.net/track/unsubscribe2.do?id=99887766">unsubscribe</a>
</td></tr></table></body></html>`;
}

const moontonRaw = (subject, who, code) => mail({
  from: '"Moonton" <noreply@mail.mobilelegends.com>',
  to: who,
  subject,
  body: moontonHtml(who, code)
});

const parityCases = [
  {
    name: 'MLBB/01 activation link',
    to: 'renbot12@devloop.store',
    envelopeFrom: 'bounce@sendcloud.net',
    raw: mail({
      from: '"Moonton" <noreply@mail.mobilelegends.com>',
      to: 'renbot12@devloop.store',
      subject: 'Moonton Account - Activation',
      body: '<p>Please activate your account.</p><a href="https://www.mobilelegends.com/inemail/activation?ext=abc123&u=cmVuYm90MTJAZGV2bG9vcC5zdG9yZQ%3D%3D&l=en">Activate</a>'
    }),
    expectCode: null,
    expectDiscord: 'Verification link clicked'
  },
  {
    name: 'MLBB/02 rebind code',
    to: 'renbot12@devloop.store',
    envelopeFrom: 'bounce@sendcloud.net',
    raw: moontonRaw('Moonton Account - Rebind', 'renbot12@devloop.store', '672347'),
    expectCode: '672347',
    expectDiscord: 'Code: **`672347`**'
  },
  {
    name: 'MLBB/03 login code to gmail',
    to: 'shoomerajarela@gmail.com',
    envelopeFrom: 'bounce@sendcloud.net',
    raw: moontonRaw('Moonton Account - Login', 'shoomerajarela@gmail.com', '672347'),
    expectCode: '672347',
    expectDiscord: 'Code: **`672347`**'
  },
  {
    name: 'MLBB/04 code starts with 0',
    to: 'renbot3@devloop.store',
    envelopeFrom: 'bounce@sendcloud.net',
    raw: moontonRaw('Moonton Account - Rebind', 'renbot3@devloop.store', '048213'),
    expectCode: '048213',
    expectDiscord: 'Code: **`048213`**'
  },
  {
    name: 'MLBB/05 LoginNotRegister no code',
    to: 'renbot10@devloop.store',
    envelopeFrom: 'bounce@sendcloud.net',
    raw: moontonRaw('Moonton Account - LoginNotRegister', 'renbot10@devloop.store', null),
    expectCode: null,
    expectDiscord: 'Moonton email, but no link or code found'
  },
  {
    name: 'MLBB/06 notice without code',
    to: 'renbot4@devloop.store',
    envelopeFrom: 'bounce@sendcloud.net',
    raw: mail({
      from: '"Moonton" <noreply@mail.mobilelegends.com>',
      to: 'renbot4@devloop.store',
      subject: 'Moonton Account - Notice',
      body: '<p>Dear user, your account settings were updated.</p>'
    }),
    expectCode: null,
    expectDiscord: 'Moonton email, but no link or code found'
  },
  {
    name: 'MLBB/07 verification subject',
    to: '20260825@devloop.store',
    envelopeFrom: 'bounce@sendcloud.net',
    raw: moontonRaw('Moonton Account - Verification', '20260825@devloop.store', '913377'),
    expectCode: '913377',
    expectDiscord: 'Code: **`913377`**'
  },
  {
    name: 'MLBB/08 Indonesian code text',
    to: 'renbot5@devloop.store',
    envelopeFrom: 'bounce@sendcloud.net',
    raw: mail({
      from: '"Moonton" <noreply@mail.mobilelegends.com>',
      to: 'renbot5@devloop.store',
      subject: 'Verifikasi Moonton',
      body: '<p>Kode verifikasi Moonton Anda: 524681</p><p>Server time: 2026-08-25 06:08:49</p>'
    }),
    expectCode: '524681',
    expectDiscord: 'Code: **`524681`**'
  },
  {
    name: 'MLBB/09 plain text rebind code',
    to: 'renbot6@devloop.store',
    envelopeFrom: 'bounce@sendcloud.net',
    raw: mail({
      from: '"Moonton" <noreply@mail.mobilelegends.com>',
      to: 'renbot6@devloop.store',
      subject: 'Moonton Account - Rebind',
      body: 'Your verification code is 246810',
      contentType: 'text/plain; charset=utf-8'
    }),
    expectCode: '246810',
    expectDiscord: 'Code: **`246810`**'
  },
  {
    name: 'Parity/Instapaper newsletter',
    to: 'x@devloop.store',
    envelopeFrom: '0101abc-000000@us-west-2.amazonses.com',
    raw: mail({
      from: 'Instapaper <no-reply@instapaper.com>',
      to: 'x@devloop.store',
      subject: 'Instapaper Weekly – Nov 22, 2026',
      body: '<p>Top stories</p><a href="http://emails.instapaper.com/CL0/http:%2F%2Fslate.com%2Flife/1/abc=452">read</a> <img src="https://compote.slate.com/a.jpeg"> © 2026'
    }),
    expectCode: null,
    expectDiscord: null
  },
  {
    name: 'Parity/Heroku accept link',
    to: 'x@devloop.store',
    envelopeFrom: '0101abc-000000@us-west-2.amazonses.com',
    raw: mail({
      from: 'Heroku <bot@heroku.com>',
      to: 'x@devloop.store',
      subject: 'Confirm your account',
      body: '<a href="https://id.heroku.com/account/accept/123/abc">Accept</a>'
    }),
    expectCode: null,
    expectDiscord: 'Verification link clicked'
  }
];

let tmpDir = '';
try {
  tmpDir = mkdtempSync(path.join(tmpdir(), 'devloop-main-'));
  const mainWorkerPath = path.join(tmpDir, 'worker-main.mjs');
  const mainSrc = execFileSync('git', ['show', 'main:src/worker.js'], { cwd: repoRoot, encoding: 'utf8' });
  writeFileSync(mainWorkerPath, mainSrc, 'utf8');
  const mainWorker = (await import(pathToFileURL(mainWorkerPath).href)).default;

  for (const c of parityCases) {
    const runOn = async w => {
      const kv = makeKV();
      const env = { DISCORD_WEBHOOK_URL: 'https://discord.test/hook', CODES_KV: kv };
      const res = await deliver(w, env, { to: c.to, from: c.envelopeFrom, raw: c.raw });
      return { ...res, kv };
    };
    const branchRes = await runOn(worker);
    const mainRes = await runOn(mainWorker);

    const branchPost = branchRes.discord.join('\n');
    const gotMatch = branchPost.match(/Code: \*\*`(\d+)`\*\*/);
    const gotCode = gotMatch ? gotMatch[1] : null;
    const discordOk = c.expectDiscord === null
      ? branchRes.discord.length === 0
      : branchPost.includes(c.expectDiscord);
    const codeOk = gotCode === c.expectCode;

    let kvOk = true;
    if (c.expectCode) {
      const { rec, arr } = storedCode(branchRes.kv, c.to);
      const item = arr && arr[arr.length - 1];
      kvOk = !!item && item.code === c.expectCode && rec.expirationTtl === 600 &&
        keysAre(item, ['alias', 'sender', 'code', 'time']);
    } else {
      kvOk = branchRes.kv.map.size === 0;
    }

    const discordIdentical = JSON.stringify(branchRes.discord) === JSON.stringify(mainRes.discord);
    const urlsIdentical = JSON.stringify(branchRes.urls) === JSON.stringify(mainRes.urls);
    const ok = discordOk && codeOk && kvOk && discordIdentical && urlsIdentical;
    const detail = `discord ${discordOk}, code want ${c.expectCode} got ${gotCode}, kv ${kvOk}, ` +
      `discordIdentical ${discordIdentical}, urlsIdentical ${urlsIdentical}`;
    check(c.name, ok, detail);
  }
} finally {
  if (tmpDir) rmSync(tmpDir, { recursive: true, force: true });
}

// ============================================================
// 4) Spam / newsletter / trap emails (14) -> 0 codes stored
// ============================================================
const spamCases = [
  {
    name: 'Spam/01 order #123456',
    from: 'Shop <orders@shop.example>',
    subject: 'Your order is on its way',
    body: '<p>Order #123456 has shipped. Track it soon.</p>'
  },
  {
    name: 'Spam/02 promo code 554433',
    from: 'Deals <promo@shop.example>',
    subject: 'Big sale this week',
    body: '<p>Use promo code 554433 at checkout for 20% off.</p>'
  },
  {
    name: 'Spam/03 invoice 889900',
    from: 'Billing <billing@shop.example>',
    subject: 'Invoice 889900',
    body: '<p>Your invoice 889900 is attached.</p>'
  },
  {
    name: 'Spam/04 tracking 654321',
    from: 'Shipping <ship@shop.example>',
    subject: 'Shipment update',
    body: '<p>Your tracking number 654321 is out for delivery.</p>'
  },
  {
    name: 'Spam/05 postal code 94025',
    from: 'Store <locator@shop.example>',
    subject: 'Store locator',
    body: '<p>Find us at 123 Main Street, Springfield, CA 94025. Postal code: 94025.</p>'
  },
  {
    name: 'Spam/06 copyright 2026',
    from: 'Acme <news@acme.example>',
    subject: 'Monthly newsletter',
    body: '<p>News and updates.</p><footer>© 2026 Acme Corp. All rights reserved.</footer>'
  },
  {
    name: 'Spam/07 dates, times, IPs with security keyword',
    from: 'Alerts <alerts@acme.example>',
    subject: 'Account security summary',
    body: '<p>Last login: 2026-12-02 06:08:49 from IP 157.20.252.51. All good.</p>'
  },
  {
    name: 'Spam/08 Instagram security notice no code + CA 94025 footer',
    from: 'Instagram <security@mail.instagram.com>',
    subject: 'New login to Instagram',
    body: '<p>We noticed a new login to your Instagram account from 157.20.252.51 on 2026-12-02 at 06:08:49.</p>' +
      '<p>If this was not you, review your security settings. No action is needed.</p>' +
      '<footer>Instagram, 1601 Willow Road, Menlo Park, CA 94025</footer><p>© 2026 Instagram</p>'
  },
  {
    name: 'Spam/09 unsubscribe link with code-like query',
    from: 'Digest <news@digest.example>',
    subject: 'Weekly digest',
    body: '<a href="https://news.example.com/unsubscribe?ref=123456&code=445566">Unsubscribe</a>'
  },
  {
    name: 'Spam/10 receipt number 778899 + currency',
    from: 'Receipts <receipts@shop.example>',
    subject: 'Receipt',
    body: '<p>Receipt number 778899. Total $12.50.</p>'
  },
  {
    name: 'Spam/11 discount code 990011',
    from: 'Offers <offers@shop.example>',
    subject: 'Member offer',
    body: '<p>Discount code 990011 expires soon.</p>'
  },
  {
    name: 'Spam/12 follower and view counts',
    from: 'Stats <stats@social.example>',
    subject: 'Social stats',
    body: '<p>You have 123456 followers and 654321 views.</p>'
  },
  {
    name: 'Spam/13 case number 123456',
    from: 'Support <support@shop.example>',
    subject: 'Support update',
    body: '<p>Case number 123456 has been closed.</p>'
  },
  {
    name: 'Spam/14 ticket 223344',
    from: 'Support <support@shop.example>',
    subject: 'Ticket updated',
    body: '<p>Your ticket 223344 was updated.</p>'
  }
];

for (const c of spamCases) {
  const kv = makeKV();
  const env = { DISCORD_WEBHOOK_URL: 'https://discord.test/hook', CODES_KV: kv };
  const raw = mail({ from: c.from, to: 'trap@devloop.store', subject: c.subject, body: c.body });
  const res = await deliver(worker, env, { to: 'trap@devloop.store', from: 'bounce@mail.example', raw });
  const ok = kv.map.size === 0 && res.urls.length === 0 &&
    !res.discord.join('\n').includes('Code: **`');
  const stored = [...kv.map.values()].map(r => r.value).join('; ');
  check(c.name, ok, `kv ${kv.map.size} ${stored.slice(0, 120)}`);
}

// ============================================================
// 5) worker.fetch() API tests
// ============================================================
const TOKEN = 'secret-token-123';

async function apiCall({ method = 'GET', url = 'https://mail.devloop.store/code?to=apiuser@devloop.store', auth = `Bearer ${TOKEN}`, env }) {
  const headers = {};
  if (auth !== null) headers.Authorization = auth;
  const res = await worker.fetch(new Request(url, { method, headers }), env);
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch {}
  return { status: res.status, json, text };
}

// Seed via email so storeCode + KV shape are exercised.
virtualNow = Date.UTC(2026, 11, 2, 3, 4, 5);
const apiT = Math.floor(virtualNow / 1000);
const kvApi = makeKV();
const apiEnv = { DEVLOOP_API_TOKEN: TOKEN, CODES_KV: kvApi };
{
  const raw = mail({
    from: 'TikTok <noreply@account.tiktok.com>',
    to: 'ApiUser@Devloop.Store',
    subject: '482913 is your TikTok verification code',
    body: '<p>Enter this code.</p>'
  });
  await deliver(worker, apiEnv, { to: 'ApiUser@Devloop.Store', from: 'bounce@account.tiktok.com', raw });
}

{
  const r = await apiCall({ auth: null, env: apiEnv });
  check('API/01 missing Authorization -> 401', r.status === 401, `status ${r.status}`);
}
{
  const r = await apiCall({ auth: 'Bearer wrong-token', env: apiEnv });
  check('API/02 wrong Bearer token -> 401', r.status === 401, `status ${r.status}`);
}
{
  const r = await apiCall({ auth: 'Basic c2VjcmV0LXRva2VuLTEyMw==', env: apiEnv });
  check('API/03 non-Bearer scheme -> 401', r.status === 401, `status ${r.status}`);
}
{
  const r = await apiCall({ env: apiEnv });
  const expected = {
    alias: 'apiuser@devloop.store',
    sender: 'noreply@account.tiktok.com',
    code: '482913',
    time: apiT
  };
  const ok = r.status === 200 && JSON.stringify(r.json) === JSON.stringify(expected) &&
    keysAre(r.json, ['alias', 'sender', 'code', 'time']);
  check('API/04 valid Bearer GET /code -> 200 exact shape', ok, `status ${r.status} body ${r.text}`);
}
{
  const r = await apiCall({ url: 'https://mail.devloop.store/code?to=' + encodeURIComponent('APIUSER@DEVLOOP.STORE'), env: apiEnv });
  const ok = r.status === 200 && r.json && r.json.code === '482913' &&
    r.json.alias === 'apiuser@devloop.store';
  check('API/05 case-insensitive alias lookup', ok, `status ${r.status} body ${r.text}`);
}
{
  const rec = kvApi.map.get('code:apiuser@devloop.store');
  const arr = JSON.parse(rec.value);
  const rawHasBodyOrSubject = rec.value.includes('"body"') || rec.value.includes('"subject"');
  const ok = arr.length === 1 && keysAre(arr[0], ['alias', 'sender', 'code', 'time']) &&
    !rawHasBodyOrSubject && rec.expirationTtl === 600;
  check('API/06 KV value has only alias/sender/code/time + TTL 600', ok, rec.value);
}
{
  const r = await apiCall({ url: 'https://mail.devloop.store/code', env: apiEnv });
  check('API/07 missing to -> 400', r.status === 400, `status ${r.status}`);
}
{
  const r = await apiCall({ url: 'https://mail.devloop.store/code?to=apiuser@devloop.store&since=abc', env: apiEnv });
  check('API/08 bad since -> 400', r.status === 400, `status ${r.status}`);
}
{
  const r = await apiCall({ method: 'POST', env: apiEnv });
  check('API/09 non-GET -> 405', r.status === 405, `status ${r.status}`);
}
{
  const r = await apiCall({ url: 'https://mail.devloop.store/other?to=apiuser@devloop.store', env: apiEnv });
  check('API/10 unknown path -> 404', r.status === 404, `status ${r.status}`);
}
{
  const r = await apiCall({ url: 'https://mail.devloop.store/code?to=nobody@devloop.store', env: apiEnv });
  check('API/11 unknown alias -> 404', r.status === 404, `status ${r.status}`);
}

// since parameter
virtualNow = Date.UTC(2026, 11, 2, 5, 0, 0);
{
  const T0 = Math.floor(virtualNow / 1000);
  const kv = makeKV();
  const env = { DEVLOOP_API_TOKEN: TOKEN, CODES_KV: kv };
  const rawOld = mail({
    from: 'TikTok <noreply@account.tiktok.com>',
    to: 'since@devloop.store',
    subject: '111111 is your TikTok verification code',
    body: '<p>Old code.</p>'
  });
  await deliver(worker, env, { to: 'since@devloop.store', from: 'bounce@account.tiktok.com', raw: rawOld });
  const rOld = await apiCall({ url: 'https://mail.devloop.store/code?to=since@devloop.store&since=' + (T0 + 1), env });
  check('API/12 since excludes older code -> 404', rOld.status === 404, `status ${rOld.status} body ${rOld.text}`);

  virtualNow += 60000;
  const T1 = Math.floor(virtualNow / 1000);
  const rawNew = mail({
    from: 'TikTok <noreply@account.tiktok.com>',
    to: 'since@devloop.store',
    subject: '222222 is your TikTok verification code',
    body: '<p>New code.</p>'
  });
  await deliver(worker, env, { to: 'since@devloop.store', from: 'bounce@account.tiktok.com', raw: rawNew });
  const rNew = await apiCall({ url: 'https://mail.devloop.store/code?to=since@devloop.store&since=' + (T0 + 1), env });
  const okNew = rNew.status === 200 && rNew.json && rNew.json.code === '222222' && rNew.json.time === T1;
  check('API/13 since matches newer code -> 200', okNew, `status ${rNew.status} body ${rNew.text}`);
}

// sender filter
virtualNow = Date.UTC(2026, 11, 2, 6, 0, 0);
{
  const kv = makeKV();
  const env = { DEVLOOP_API_TOKEN: TOKEN, CODES_KV: kv };
  const rawTik = mail({
    from: 'TikTok <no-reply@tiktokmail.com>',
    to: 'sender@devloop.store',
    subject: '333 444 is your TikTok code',
    body: '<p>Use it.</p>'
  });
  await deliver(worker, env, { to: 'sender@devloop.store', from: 'bounce@tiktokmail.com', raw: rawTik });
  virtualNow += 10000;
  const rawMlbb = mail({
    from: '"Moonton" <noreply@mail.mobilelegends.com>',
    to: 'sender@devloop.store',
    subject: 'Moonton Account - Rebind',
    body: '<p>Your verification code is: <b>555666</b></p>'
  });
  await deliver(worker, env, { to: 'sender@devloop.store', from: 'bounce@sendcloud.net', raw: rawMlbb });

  const rAll = await apiCall({ url: 'https://mail.devloop.store/code?to=sender@devloop.store', env });
  const rTik = await apiCall({ url: 'https://mail.devloop.store/code?to=sender@devloop.store&sender=tiktokmail', env });
  const rMlbb = await apiCall({ url: 'https://mail.devloop.store/code?to=sender@devloop.store&sender=mobilelegends', env });
  const rNone = await apiCall({ url: 'https://mail.devloop.store/code?to=sender@devloop.store&sender=nomatch', env });
  const ok = rAll.status === 200 && rAll.json.code === '555666' &&
    rTik.status === 200 && rTik.json.code === '333444' &&
    rMlbb.status === 200 && rMlbb.json.code === '555666' &&
    rNone.status === 404;
  check('API/14 sender filters matching entries', ok,
    `all ${rAll.json && rAll.json.code}, tiktok ${rTik.json && rTik.json.code}, mlbb ${rMlbb.json && rMlbb.json.code}, none ${rNone.status}`);
}

// TTL expiry via KV expirationTtl + Date.now
virtualNow = Date.UTC(2026, 11, 2, 7, 0, 0);
{
  const kv = makeKV();
  const env = { DEVLOOP_API_TOKEN: TOKEN, CODES_KV: kv };
  const raw = mail({
    from: 'TikTok <noreply@account.tiktok.com>',
    to: 'ttl@devloop.store',
    subject: '482913 is your TikTok verification code',
    body: '<p>Expires soon.</p>'
  });
  await deliver(worker, env, { to: 'ttl@devloop.store', from: 'bounce@account.tiktok.com', raw });
  const ttl = kv.map.get('code:ttl@devloop.store').expirationTtl;
  virtualNow += 599 * 1000;
  const rValid = await apiCall({ url: 'https://mail.devloop.store/code?to=ttl@devloop.store', env });
  virtualNow += 2 * 1000;
  const rExpired = await apiCall({ url: 'https://mail.devloop.store/code?to=ttl@devloop.store', env });
  const ok = ttl === 600 && rValid.status === 200 && rValid.json.code === '482913' && rExpired.status === 404;
  check('API/15 TTL: 200 at +599s, 404 at +601s (KV expirationTtl 600)',
    ok, `ttl ${ttl}, valid ${rValid.status}, expired ${rExpired.status}`);
}

// Worker-side Date.now TTL filter independent of KV expiry
virtualNow = Date.UTC(2026, 11, 2, 8, 0, 0);
{
  const kv = makeKV();
  const env = { DEVLOOP_API_TOKEN: TOKEN, CODES_KV: kv };
  const nowSec = Math.floor(virtualNow / 1000);
  const key = 'code:filter@devloop.store';
  const item = oldSec => [{ alias: 'filter@devloop.store', sender: 'noreply@account.tiktok.com', code: '777777', time: oldSec }];
  await kv.put(key, JSON.stringify(item(nowSec - 600)), {});
  const rEdge = await apiCall({ url: 'https://mail.devloop.store/code?to=filter@devloop.store', env });
  await kv.put(key, JSON.stringify(item(nowSec - 601)), {});
  const rOld = await apiCall({ url: 'https://mail.devloop.store/code?to=filter@devloop.store', env });
  const ok = rEdge.status === 200 && rOld.status === 404;
  check('API/16 Date.now TTL filter: 600s accepted, 601s rejected -> 404',
    ok, `edge ${rEdge.status}, old ${rOld.status}`);
}

// Review hardening tests: checkout promo trap, hyphenated/colon code, strict `to`, KV get failure -> 503
{
  const kv = makeKV();
  const env = { DISCORD_WEBHOOK_URL: 'https://discord.test/hook', DEVLOOP_API_TOKEN: TOKEN, CODES_KV: kv };
  await deliver(worker, env, {
    to: 'promo@devloop.store',
    from: 'bounce@shop.example',
    raw: mail({
      from: 'Shop <deals@shop.example>',
      to: 'promo@devloop.store',
      subject: 'Save 20% today',
      body: '<p>Use code 123456 at checkout to save on your order!</p>'
    })
  });
  check('Review/01 checkout promo code ignored', kv.map.size === 0, `kv size ${kv.map.size}`);

  await deliver(worker, env, {
    to: 'hyphen@devloop.store',
    from: 'bounce@tiktokmail.com',
    raw: mail({
      from: 'TikTok <no-reply@tiktokmail.com>',
      to: 'hyphen@devloop.store',
      subject: 'TikTok: 654-321',
      body: '<p>Log in now.</p>'
    })
  });
  const rHyphen = await apiCall({ url: 'https://mail.devloop.store/code?to=hyphen@devloop.store', env });
  check('Review/02 subject TikTok: 654-321 parsed', rHyphen.status === 200 && rHyphen.json.code === '654321', rHyphen.text);

  const rBad1 = await apiCall({ url: 'https://mail.devloop.store/code?to=' + encodeURIComponent('@'), env });
  const rBad2 = await apiCall({ url: 'https://mail.devloop.store/code?to=' + encodeURIComponent('foo@'), env });
  check('Review/03 malformed to (@, foo@) -> 400', rBad1.status === 400 && rBad2.status === 400, `${rBad1.status}, ${rBad2.status}`);

  const brokenEnv = {
    DEVLOOP_API_TOKEN: TOKEN,
    CODES_KV: { async get() { throw new Error('kv down'); } }
  };
  const rErr = await apiCall({ url: 'https://mail.devloop.store/code?to=hyphen@devloop.store', env: brokenEnv });
  check('Review/04 KV get failure -> 503', rErr.status === 503, `status ${rErr.status}`);
}

Date.now = realNow;
process.stdout.write(`PASS: ${pass}  FAIL: ${fail}\n`);
process.exitCode = fail > 0 ? 1 : 0;
