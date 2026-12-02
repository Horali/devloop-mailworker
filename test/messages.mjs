// Fake-email test for the worker. Catches Discord posts instead of sending them.
import { pathToFileURL } from 'node:url';
const worker = (await import(pathToFileURL(process.argv[2]).href)).default;

const posts = [];
globalThis.fetch = async (url, opts) => {
  if (String(url).startsWith('https://discord.test')) { posts.push(JSON.parse(opts.body).content); return new Response('ok'); }
  return new Response('<html>ok</html>', { status: 200 });
};
console.log = () => {};  // hide worker logs

const mail = (from, subject, html) =>
  `From: ${from}\r\nTo: x@devloop.store\r\nSubject: ${subject}\r\nContent-Type: text/html; charset=utf-8\r\n\r\n${html}`;

const cases = [
  ['newsletter', mail('Instapaper <no-reply@instapaper.com>', 'Instapaper Weekly – Nov 22, 2026',
    '<p>Top stories</p><a href="http://emails.instapaper.com/CL0/http:%2F%2Fslate.com%2Flife/1/abc=452">read</a> <img src="https://compote.slate.com/a.jpeg"> © 2026')],
  ['mlbb code', mail('"Moonton" <noreply@mail.mobilelegends.com>', 'Moonton Account - Rebind',
    '<p>Dear user,</p><p>Your verification code is: <b>482913</b></p><p>Valid for 30 minutes.</p><img src="https://x.sendcloud.net/track/open2/9999.gif"><a href="https://x.sendcloud.net/track/unsubscribe2.do?id=1">unsubscribe</a>')],
  ['moonton no code', mail('"Moonton" <noreply@mail.mobilelegends.com>', 'Moonton Account - Notice',
    '<p>Dear user, your account settings were updated.</p>')],
  ['link', mail('Heroku <bot@heroku.com>', 'Confirm your account',
    '<a href="https://id.heroku.com/account/accept/123/abc">Accept</a>')],
];

for (const [name, raw] of cases) {
  posts.length = 0;
  const waits = [], forwarded = [];
  await worker.email(
    { to: 'x@devloop.store', from: '0101abc-000000@us-west-2.amazonses.com', raw: new Response(raw).body,
      forward: async addr => { forwarded.push(addr); } },
    { DISCORD_WEBHOOK_URL: 'https://discord.test/hook', FORWARD_TO: 'copy@gmail.test' },
    { waitUntil: p => waits.push(p) });
  await Promise.all(waits);
  process.stdout.write(`--- ${name}  [gmail copy: ${forwarded.join(',') || 'NONE'}]\n${posts.join('\n')}\n`);
}

// Gmail copy fails (e.g. address not verified): Discord must say so, and parsing still runs.
{
  posts.length = 0; const waits = [];
  await worker.email(
    { to: 'x@devloop.store', from: 'a@b.c', raw: new Response(cases[1][1]).body,
      forward: async () => { throw new Error('destination address not verified'); } },
    { DISCORD_WEBHOOK_URL: 'https://discord.test/hook', FORWARD_TO: 'copy@gmail.test' },
    { waitUntil: p => waits.push(p) });
  await Promise.all(waits);
  process.stdout.write(`--- gmail copy fails\n${posts.join('\n')}\n`);
}
