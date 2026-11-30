# devloop.store mail worker

A Cloudflare Email Worker that catches every email sent to `*@devloop.store`, finds
the verification link **or** the verification code inside it, acts on it, and reports
to Discord. Free, no server to run. Built by Hora.

> **Who's working on this:** address the user as **Hora** (or Horali). Explain things
> in plain, everyday language — no heavy jargon without a quick explanation.

---

## What it does

```
A website sends a verification email
        │
        ▼
<anything>@devloop.store ── Cloudflare Email Routing
        │                    • admin@devloop.store → forwarded to the devloop Gmail
        │                    • *@devloop.store     → this Worker (catch-all)
        ▼
Worker "verification-link-parser"  (plain JS, no npm deps)
        │ 1. parse the raw email (hand-written MIME parser)
        │ 2. find a verification LINK and/or a verification CODE
        │ 3. if link → "click" it (3 strategies, fastest first)
        │    if code → post the code
        │ 4. report to Discord (webhook)
        ▼
Discord:  ✅ link clicked  /  ⚡ MLBB activated via API  /  🔑 code: 123456
          /  ⚠️ nothing found (+ body snippet)  /  ❌ error
```

Main use: a friend (Ren) sets up and rebinds his own Mobile Legends (Moonton)
accounts at `renbotN@devloop.store`, and this takes care of the email-verification
step so he doesn't have to open each message by hand.

---

## Current state (2026-11-30)

- **Deployed worker is the OLD version** — link-clicking only, no code extraction.
- **This repo has the NEW version** (`src/worker.js`) which adds **OTP / rebind code
  extraction** — see "Immediate task" below. It needs deploying.
- MLBB **registration/activation** works and is fast (direct API, see `docs/`).
- MLBB **rebind** emails carry a **6-digit code, not a link** — that's what the new
  version handles.

### Immediate task
1. Deploy `src/worker.js` (`wrangler deploy`).
2. Have Ren hit "resend email" on a rebind account.
3. Confirm Discord shows `🔑 Verification code: \`123456\``.
4. If it instead shows "no link or code found" + a body snippet, read the snippet to
   see the real code format and tighten `findCode()` in `src/worker.js`.

---

## How the worker works (the parts worth knowing)

**Hand-written MIME parser** (no libraries): unfolds wrapped headers, reads the
multipart boundary *keeping its original upper/lower case*, walks nested parts,
decodes base64 / quoted-printable bodies and `=?UTF-8?B?…?=` subjects. Early bugs it
fixes: a lower-cased boundary, and folded headers garbling `Content-Type`, which left
links mangled with `=3D`.

**Link picking** — keep links matching
`/verif|confirm|activat|accept|validat|rebind/i`; reject links whose **hostname+path**
(not the query string) match
`/unsubscribe|delete|remove|logout|login|signin|sign-in|password|reset|opt.?out|preferences/i`.
Checking only host+path stops a random token in the query from tripping the block.

**Code picking** (`findCode`) — for emails with no link (e.g. MLBB rebind). Strips the
HTML to text, then looks for a 4–8 digit number near a keyword
(`verif|confirm|rebind|security|one-time|OTP|code|PIN|验证码…`), or a lone 6-digit
number when a code keyword is present. Conservative, so order IDs / years don't match.

**Clicking a link — 3 strategies, fastest first:**
1. **Direct MLBB API** (~1 s, no browser). Reverse-engineered — see
   `docs/mlbb-reverse-engineering.md`.
2. **Headless Chrome** via the `BROWSER` binding (Cloudflare Browser Rendering),
   driven by a tiny hand-written Chrome DevTools Protocol client (Puppeteer was too
   big to upload). Polls the page every 500 ms, stops on success/fail words, always
   closes the browser. Free plan = **10 browser-minutes/day** (MLBB no longer uses it).
3. **Plain `fetch()`** — enough for simple sites (e.g. Instapaper).

**Discord** — every email produces a message, failures included. The webhook URL is
the secret `DISCORD_WEBHOOK_URL` (never in code).

---

## Deploy & operate

```bash
npm install                       # installs wrangler (dev dependency)
wrangler login                    # or set CLOUDFLARE_API_TOKEN
wrangler secret put DISCORD_WEBHOOK_URL   # paste the Discord webhook, once
wrangler deploy                   # push the worker
wrangler tail --format pretty     # watch live logs while testing
```

Key IDs / bindings:
- Worker name: `verification-link-parser`
- Account id: `8a257295c7290e884d1018b1a7403682`
- Zone: `devloop.store` — id `7ab0f1f3bd986bc9c397dd6bbc5a5134`
- Binding: `BROWSER` (Browser Rendering) · Secret: `DISCORD_WEBHOOK_URL`
- Email routing (dashboard/API, not wrangler): `admin@` → devloop Gmail; `*@` → worker.

> **Note:** the worker receives email; it does **not** store emails. Once an email is
> processed it's gone. So a code can only be captured live — deploy first, then resend.

### Pausing the clicker (to inspect an email by hand)
Point the catch-all at the Gmail inbox instead of the worker, via the Email Routing
API (`PUT /zones/<zone>/email/routing/rules/catch_all` with a `forward` action), then
switch it back to a `worker` action afterwards. Requires Cloudflare auth.

---

## Limits & caveats (be honest about these)
- Cloudflare free plan: ~100k worker runs/day; email routing effectively unlimited;
  Browser Rendering 10 min/day (MLBB skips it).
- The real bottleneck is Moonton's side: if a lot of verification emails go to one
  domain in a short window, Moonton may slow down or stop sending to it. If emails stop
  arriving, that's usually why — spread the sign-ups out over time.
- Moonton can change the activation sign recipe anytime; the browser fallback covers
  it. You'd notice because Discord stops showing ⚡.
- `devloop.store` renews yearly at DomaiNesia.
- Debugging: Email Routing has an activity log (GraphQL `emailRoutingAdaptive`);
  action `worker / dropped` is normal (means "not forwarded"). Worker observability is on.

## Known test sites (send one-click verification links)
Instapaper (plain fetch is enough) · Heroku (link says "accept") · Calendly · Mobile Legends.

## Future idea: wire this into the new app
Hora is building a GoLogin-style multi-profile anti-detect browser. Plan is to give
each profile its own `@devloop.store` address, have the worker write each email event
to D1/KV, expose an authenticated inbox API the app polls, and for session-bound sites
open the link inside the matching profile instead of auto-clicking. Not started.
