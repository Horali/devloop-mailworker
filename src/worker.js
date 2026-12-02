// verification-link-parser — Cloudflare Email Worker (no npm packages)

const KEYWORDS = /verif|confirm|activat|accept|validat|rebind/i;   // verify, verification, activate, activation, rebind, ...
const BLOCKED  = /unsubscribe|delete|remove|logout|login|signin|sign-in|password|reset|opt.?out|preferences/i;
const FETCH_TIMEOUT_MS = 10000;
const MOBILE_UA = 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Mobile/15E148 Safari/604.1';

export default {
  async email(message, env, ctx) {
    const to = message.to;
    let from = message.from;   // envelope sender (often an ugly bounce address)
    let subject = '';

    // Safety copy FIRST: forward the untouched email to Gmail before any parsing,
    // so the email is still readable there if the code below breaks.
    // FORWARD_TO is a wrangler secret and must be a verified Email Routing destination.
    let forwardFailed = '';
    if (env.FORWARD_TO) {
      try { await message.forward(env.FORWARD_TO); }
      catch (e) { forwardFailed = (e && e.message) || String(e); console.error('Forward failed:', forwardFailed); }
    }
    if (forwardFailed) {
      ctx.waitUntil(notifyDiscord(env, `📮 **Gmail copy failed** for \`${to}\`: ${forwardFailed}`));
    }

    try {
      const raw = await new Response(message.raw).text();
      const top = splitHeadersBody(raw).headers;
      subject = decodeHeaderValue(getHeader(top, 'subject'));
      from = senderName(decodeHeaderValue(getHeader(top, 'from'))) || from;

      const body = extractBody(raw);
      const urls = extractUrls(body);
      const picks = urls.filter(isVerificationUrl);
      const code = findCode(body, subject);        // OTP / rebind code, if any

      console.log(JSON.stringify({ to, from, subject, urlCount: urls.length, picks, code }));

      if (picks.length === 0) {
        // No clickable link. Many Moonton "Rebind" emails carry a 6-digit CODE instead.
        if (code) {
          ctx.waitUntil(notifyDiscord(env,
            `🔑 **Verification code**\n📬 To: \`${to}\`\n📤 From: \`${from}\`\n📝 Subject: ${subject}\n🔢 Code: **\`${code}\`**`));
          return;
        }
        // Nothing we recognize (newsletters etc.) — muted in Discord.
        // The links and a body snippet go to the worker logs only (wrangler tail).
        console.log(JSON.stringify({ unmatched: true, links: urls.slice(0, 5), body: bodySnippet(body) }));
        // Safety net: a Moonton email with no link or code means findCode() missed it.
        if (/moonton|mobile ?legends/i.test(from + ' ' + subject + ' ' + message.from)) {
          ctx.waitUntil(notifyDiscord(env,
            `⚠️ **Moonton email, but no link or code found** — **${subject || '(no subject)'}** → \`${to}\`\n` +
            `📄 ${bodySnippet(body)}`));
        }
        return;
      }

      const target = picks[0];
      ctx.waitUntil(clickLink(target, env).then(status => notifyDiscord(env,
        `✅ **Verification link clicked**\n📬 To: \`${to}\`\n📤 From: \`${from}\`\n📝 Subject: ${subject}\n🔗 URL: <${target}>\n📊 Result: ${status}` +
        (code ? `\n🔢 Code also in email: **\`${code}\`**` : ''))));
    } catch (e) {
      console.error('Error processing email:', e && e.stack || e);
      ctx.waitUntil(notifyDiscord(env, `❌ **Worker error**\n📬 To: \`${to}\`\n📤 From: \`${from}\`\n💥 ${e && e.message}`));
    }
  }
};

// "Instapaper <no-reply@instapaper.com>" -> "Instapaper"; bare address stays as is.
function senderName(fromHeader) {
  if (!fromHeader) return '';
  const m = fromHeader.match(/^\s*"?([^"<]*?)"?\s*<([^>]+)>/);
  if (m) return m[1].trim() || m[2].trim();
  return fromHeader.trim();
}

// ---------- link picking ----------

function isVerificationUrl(url) {
  let u;
  try { u = new URL(url); } catch { return false; }
  // Block check only on host + path, so random tokens in the query can't trip it
  if (BLOCKED.test(u.hostname + u.pathname)) return false;
  return KEYWORDS.test(url);
}

function extractUrls(body) {
  const found = body.match(/https?:\/\/[^\s"'<>\])}]+/g) || [];
  const cleaned = found.map(u => u
    .replace(/&amp;/g, '&')
    .replace(/&#x3d;|&#61;/gi, '=')
    .replace(/[.,;:!?)>\]]+$/, ''));
  return [...new Set(cleaned)];
}

// ---------- OTP / verification-code extraction ----------

// Turn HTML (or text) body into readable plain text for code/snippet scanning.
function toText(body) {
  return String(body)
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&#x([0-9a-f]+);/gi, (_, h) => String.fromCharCode(parseInt(h, 16)))
    .replace(/&#(\d+);/g, (_, n) => String.fromCharCode(+n))
    .replace(/\s+/g, ' ')
    .trim();
}

// Short, readable body preview (tracking URLs stripped) for the "unknown email" case.
function bodySnippet(body) {
  const t = toText(body).replace(/https?:\/\/\S+/g, '[link]');
  return (t.slice(0, 400) || '(empty)');
}

// Find a 4–8 digit verification/OTP code. Conservative: needs a code-ish keyword nearby.
function findCode(body, subject) {
  // Drop links, email addresses, dates, times and IPs first, so their digits can't match
  // (renbot12@..., track IDs, "Server time: 2026-12-02 06:08:49", "IP address: 157.20.252.51").
  const strip = s => String(s || '')
    .replace(/https?:\/\/\S+/g, ' ')
    .replace(/\S+@\S+/g, ' ')
    .replace(/\b\d{4}[-/.]\d{1,2}[-/.]\d{1,2}\b/g, ' ')          // 2026-12-02
    .replace(/\b\d{1,2}[-/.]\d{1,2}[-/.]\d{2,4}\b/g, ' ')        // 02/12/2026
    .replace(/\b\d{1,2}:\d{2}(?::\d{2})?\b/g, ' ')               // 06:08:49
    .replace(/\b\d{1,3}(?:\.\d{1,3}){3}\b/g, ' ');               // 157.20.252.51
  const text = strip(toText(body));
  const hay = strip(subject) + ' \n ' + text;
  const CODE_KW = /(verif\w*|confirm\w*|rebind|security|one[\s-]?time|\bOTP\b|\bcode\b|\bPIN\b|验证码|验证|校验)/i;
  const isYear = n => /^(19|20)\d{2}$/.test(n);   // a lone 4-digit year is never the code
  const first = re => { for (const m of hay.matchAll(re)) if (!isYear(m[1])) return m[1]; return null; };

  // 1) keyword ... number  (e.g. "verification code is 123456")
  let c = first(/(?:verif\w*|confirm\w*|rebind|security|one[\s-]?time|OTP|code|PIN|验证码|验证)[\s\S]{0,40}?\b(\d{4,8})\b/gi);
  if (c) return c;

  // 2) number ... keyword  (e.g. "123456 is your verification code")
  c = first(/\b(\d{4,8})\b[\s\S]{0,25}?(?:is your|verif\w*|confirm\w*|\bcode\b|OTP)/gi);
  if (c) return c;

  // 3) a single standalone 6-digit number, only if a code keyword appears somewhere
  if (CODE_KW.test(hay)) {
    const sixes = text.match(/(?<!\d)\d{6}(?!\d)/g);
    if (sixes && new Set(sixes).size === 1) return sixes[0];
  }
  return null;
}

async function clickLink(url, env) {
  // 0) Mobile Legends: call their activation API directly (no browser, ~0.5s)
  let directNote = '';
  try {
    const r = await mlbbDirect(url);
    if (r) {
      if (r.ok) return `⚡ activated directly via MLBB API (${r.ms}ms) ✔\n📄 Server says: ${r.summary}`;
      if (r.raw && Number(r.raw.code) === 1001) return `⚡ MLBB says this account is already activated (${r.ms}ms) ✔\n📄 Server says: ${r.summary}`;
      directNote = `direct API said: ${r.summary} → `;
    }
  } catch (err) { directNote = `direct API error (${err && err.message}) → `; }

  // 1) Real browser (runs the page's JavaScript) via the Browser Rendering binding
  let browserErr = '';
  if (env.BROWSER) {
    try {
      const text = await openInBrowser(env.BROWSER, url);
      return `${directNote}opened in real browser ✔\n📄 Page says: ${String(text).replace(/\s+/g, ' ').trim().slice(0, 200) || '(no text)'}`;
    } catch (err) {
      console.log('Browser failed:', err && err.message);
      browserErr = `${directNote}browser failed (${err && err.message}) → `;
    }
  }

  // 2) Fallback: plain visit (works for simple sites like Instapaper)
  try {
    const resp = await fetchWithTimeout(url, {
      redirect: 'follow',
      headers: {
        'User-Agent': MOBILE_UA,
        'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
        'Accept-Language': 'en-US,en;q=0.9'
      }
    }, FETCH_TIMEOUT_MS);
    return `${browserErr}plain visit, HTTP ${resp.status}`;
  } catch (err) {
    return `${browserErr}FAILED: ${err.message}`;
  }
}

// ---------- tiny Chrome DevTools client over the Browser Rendering binding ----------

async function openInBrowser(binding, url) {
  const FAKE = 'https://fake.host';
  const acq = await binding.fetch(`${FAKE}/v1/devtools/browser`, { method: 'POST' });
  const acqText = await acq.text();
  if (acq.status !== 200) throw new Error(`no browser: ${acq.status} ${acqText.slice(0, 120)}`);
  const { sessionId: browserSession } = JSON.parse(acqText);

  const up = await binding.fetch(`${FAKE}/v1/devtools/browser/${browserSession}`, { headers: { Upgrade: 'websocket' } });
  const ws = up.webSocket;
  if (!ws) throw new Error('no devtools socket');
  ws.accept();

  let nextId = 1;
  const pending = new Map();
  const listeners = [];
  ws.addEventListener('message', ev => {
    let msg; try { msg = JSON.parse(typeof ev.data === 'string' ? ev.data : new TextDecoder().decode(ev.data)); } catch { return; }
    if (msg.id && pending.has(msg.id)) {
      const { resolve, reject } = pending.get(msg.id); pending.delete(msg.id);
      msg.error ? reject(new Error(msg.error.message)) : resolve(msg.result);
    } else if (msg.method) {
      for (const l of listeners) l(msg);
    }
  });
  const send = (method, params = {}, sessionId) => new Promise((resolve, reject) => {
    const id = nextId++;
    pending.set(id, { resolve, reject });
    ws.send(JSON.stringify(sessionId ? { id, method, params, sessionId } : { id, method, params }));
    setTimeout(() => { if (pending.delete(id)) reject(new Error(method + ' timed out')); }, 20000);
  });
  const waitFor = (method, sid, ms) => new Promise(resolve => {
    const l = m => { if (m.method === method && m.sessionId === sid) { listeners.splice(listeners.indexOf(l), 1); resolve(true); } };
    listeners.push(l);
    setTimeout(() => { const i = listeners.indexOf(l); if (i >= 0) listeners.splice(i, 1); resolve(false); }, ms);
  });

  try {
    const { targetId } = await send('Target.createTarget', { url: 'about:blank' });
    const { sessionId: sid } = await send('Target.attachToTarget', { targetId, flatten: true });
    await send('Network.setUserAgentOverride', { userAgent: MOBILE_UA }, sid);
    await send('Page.enable', {}, sid);
    const loaded = waitFor('Page.loadEventFired', sid, 15000);
    await send('Page.navigate', { url }, sid);
    await loaded;
    // Poll every 500ms for up to 8s — stop early if we see a success/failure keyword
    const POLL_MS = 500, MAX_POLLS = 16;  // 16 × 500ms = 8s max
    const DONE = /congratulat|has been created|success|activated|verified|confirmed|failed|expired|invalid|error/i;
    let text = '';
    for (let i = 0; i < MAX_POLLS; i++) {
      await new Promise(r => setTimeout(r, POLL_MS));
      const res = await send('Runtime.evaluate', { expression: 'document.body ? document.body.innerText : ""', returnByValue: true }, sid);
      text = (res && res.result ? res.result.value : '').replace(/\s+/g, ' ').trim();
      if (DONE.test(text)) break;   // page finished — no need to wait longer
    }
    return text;
  } finally {
    try { await send('Browser.close'); } catch {}
    try { ws.close(); } catch {}
  }
}

async function fetchWithTimeout(url, opts, ms) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), ms);
  try { return await fetch(url, { ...opts, signal: controller.signal }); }
  finally { clearTimeout(timer); }
}

async function notifyDiscord(env, content) {
  const webhookUrl = env.DISCORD_WEBHOOK_URL;
  if (!webhookUrl) return;
  await fetch(webhookUrl, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ content: content.slice(0, 1990) })
  }).catch(() => {});
}

// ---------- MIME parsing ----------

function splitHeadersBody(part) {
  const m = part.match(/\r?\n\r?\n/);
  if (!m) return { headers: part, body: '' };
  return { headers: part.slice(0, m.index), body: part.slice(m.index + m[0].length) };
}

// Headers can be folded across lines ("Content-Type: multipart/alternative;\r\n\tboundary=...")
function getHeader(headers, name) {
  const unfolded = headers.replace(/\r?\n[ \t]+/g, ' ');
  const re = new RegExp('^' + name + ':[ \\t]*(.*)$', 'im');
  const m = unfolded.match(re);
  return m ? m[1].trim() : '';
}

function getBoundary(contentType) {
  const m = contentType.match(/boundary\s*=\s*(?:"([^"]+)"|([^;\s]+))/i);   // keep original case!
  return m ? (m[1] || m[2]) : null;
}

function extractBody(raw) {
  const { html, text } = walkPart(raw);
  return [html, text].filter(Boolean).join('\n');
}

function walkPart(part) {
  const { headers, body } = splitHeadersBody(part);
  const ct = getHeader(headers, 'content-type') || 'text/plain';

  if (/^multipart\//i.test(ct)) {
    const boundary = getBoundary(ct);
    if (!boundary) return { html: '', text: '' };
    let html = '', text = '';
    const pieces = body.split('--' + boundary);
    for (const piece of pieces.slice(1)) {
      if (piece.startsWith('--')) break;          // closing boundary
      const sub = walkPart(piece.replace(/^\r?\n/, ''));
      html += sub.html; text += sub.text;
    }
    return { html, text };
  }

  if (/^text\/html/i.test(ct)) return { html: decodeTransfer(headers, body), text: '' };
  if (/^text\/plain/i.test(ct)) return { html: '', text: decodeTransfer(headers, body) };
  return { html: '', text: '' };                  // attachments, images, etc.
}

function decodeTransfer(headers, body) {
  const enc = getHeader(headers, 'content-transfer-encoding').toLowerCase();
  if (enc === 'base64') {
    try { return utf8(atob(body.replace(/[^A-Za-z0-9+/=]/g, ''))); } catch { return body; }
  }
  if (enc === 'quoted-printable') {
    return utf8(body
      .replace(/=\r?\n/g, '')
      .replace(/=([0-9A-Fa-f]{2})/g, (_, h) => String.fromCharCode(parseInt(h, 16))));
  }
  return body;
}

function utf8(binary) {
  try {
    const bytes = Uint8Array.from(binary, c => c.charCodeAt(0));
    return new TextDecoder('utf-8').decode(bytes);
  } catch { return binary; }
}

// "=?UTF-8?B?...?=" style subjects
function decodeHeaderValue(v) {
  return v.replace(/=\?([^?]+)\?([bBqQ])\?([^?]*)\?=/g, (_, cs, enc, txt) => {
    try {
      if (enc.toUpperCase() === 'B') return utf8(atob(txt));
      return utf8(txt.replace(/_/g, ' ').replace(/=([0-9A-Fa-f]{2})/g, (_, h) => String.fromCharCode(parseInt(h, 16))));
    } catch { return txt; }
  });
}

// ---------- Mobile Legends direct activation ----------
// The activation page just POSTs the link's own values to accountmtapi, signed with
// md5( alphabetically sorted "key=value" pairs + "&op=create" ). No secret involved.
async function mlbbDirect(url) {
  let u; try { u = new URL(url); } catch { return null; }
  if (!/(^|\.)mobilelegends\.com$/.test(u.hostname) || !/\/inemail\/activation/.test(u.pathname)) return null;
  const ext = u.searchParams.get('ext'), uParam = u.searchParams.get('u');
  if (!ext || !uParam) return null;
  let account; try { account = utf8(atob(uParam)); } catch { return null; }
  const params = { account, md5pwd: '', ext, custom_account: '', app_id: '', pre_guid: '', role_id: '', country: '' };
  const signStr = Object.keys(params).sort().map(k => k + '=' + params[k]).join('&') + '&op=create';
  const sign = await md5Hex(signStr);
  const t0 = Date.now();
  const resp = await fetchWithTimeout('https://accountmtapi.mobilelegends.com/', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'Accept': 'application/json, text/plain, */*',
      'Accept-Language': 'en-US,en;q=0.9',
      'Origin': 'https://mtacc.mobilelegends.com',
      'Referer': 'https://mtacc.mobilelegends.com/',
      'User-Agent': MOBILE_UA
    },
    body: JSON.stringify({ op: 'create', sign, params, lang: u.searchParams.get('l') || 'en' })
  }, FETCH_TIMEOUT_MS);
  const text = await resp.text();
  let j = null; try { j = JSON.parse(text); } catch {}
  const ok = resp.status === 200 && j && Number(j.code) === 0;
  const summary = j ? `code ${j.code} — ${j.message}` : `HTTP ${resp.status} ${text.slice(0, 100)}`;
  return { ok, summary, ms: Date.now() - t0, raw: j || text.slice(0, 300) };
}

async function md5Hex(s) {
  const buf = await crypto.subtle.digest('MD5', new TextEncoder().encode(s));
  return [...new Uint8Array(buf)].map(b => b.toString(16).padStart(2, '0')).join('');
}
