// Moonton code-email format (from Hora's screenshot), in several variants.
import { pathToFileURL } from 'node:url';
const worker = (await import(pathToFileURL(process.argv[2]).href)).default;
const posts = [];
globalThis.fetch = async (url, opts) => { posts.push(JSON.parse(opts.body).content); return new Response('ok'); };
console.log = () => {};

const body = (who, code) => `<html><head><title>Moonton</title></head><body>
<table><tr><td><img src="https://x.sendcloud.net/logo.png"></td></tr>
<tr><td><p>Dear <a href="mailto:${who}">${who}</a>,</p>
${code ? `<p>Verification code:</p><p style="font-size:32px"><b>${code}</b></p>` : '<p>This email address is not registered to a Moonton account. Please register first.</p>'}
<p>Someone tried to use Moonton Account Center to modify your account settings. If this was you, please use the code above to confirm your identity. The verification code is valid for 10 minutes.</p>
<p>Reason: Log in via email verification</p><p>Server time: 2026-08-25 06:08:49</p><p>IP address: 157.20.252.51</p>
<p style="color:red">Please note:</p><p style="color:red">No one can complete the process without this mail. If this wasn't you, please reset your password of your Moonton account.</p>
<img src="https://x.sendcloud.net/track/open2/1234567.gif"><a href="https://x.sendcloud.net/track/unsubscribe2.do?id=99887766">unsubscribe</a>
</td></tr></table></body></html>`;

const cases = [
  ['login, gmail address', 'Moonton Account - Login', 'shoomerajarela@gmail.com', '672347'],
  ['rebind, devloop address', 'Moonton Account - Rebind', 'renbot12@devloop.store', '672347'],
  ['code starts with 0', 'Moonton Account - Rebind', 'renbot3@devloop.store', '048213'],
  ['verification subject', 'Moonton Account - Verification', '20260825@devloop.store', '913377'],
  // Real bug 2026-12-02: no code in the email, worker posted the year from "Server time".
  ['no code (LoginNotRegister)', 'Moonton Account - LoginNotRegister', 'renbot10@devloop.store', null],
];
let bad = 0;
for (const [name, subject, who, code] of cases) {
  posts.length = 0; const waits = [];
  const raw = `From: "Moonton" <noreply@mail.mobilelegends.com>\r\nTo: ${who}\r\nSubject: ${subject}\r\nContent-Type: text/html; charset=utf-8\r\n\r\n${body(who, code)}`;
  await worker.email({ to: who, from: 'bounce@sendcloud.net', raw: new Response(raw).body },
    { DISCORD_WEBHOOK_URL: 'https://discord.test/hook' }, { waitUntil: p => waits.push(p) });
  await Promise.all(waits);
  const got = (posts.join('\n').match(/Code: \*\*`(\d+)`/) || [])[1];
  const ok = (got ?? null) === code;
  if (!ok) bad++;
  process.stdout.write(`${ok ? 'PASS' : 'FAIL'}  ${name}: want ${code ?? 'nothing'}, got ${got ?? 'nothing'}\n`);
}
process.stdout.write(bad ? `${bad} failed\n` : 'all passed\n');
