Status: active
Needs user: no
Updated: 2026-12-02 14:10
Agent: Claude desktop app (Code tab), Opus 5.5

## Goal and why
Deploy `src/worker.js` (adds 6-digit code extraction for MLBB rebind emails).
The old worker only clicked links, so rebind codes got lost.

## Current state
- Live: version `d7b2862c-5aeb-4fea-99fa-0ac6d2b16136` (code extraction + clean Discord messages).
- Unmatched emails (newsletters) post NOTHING in Discord (Hora's choice); links + body snippet go to logs.
  Exception: an unmatched Moonton/Mobile Legends email still posts a warning + body snippet.
  To debug a missed code, read `npx wrangler tail` (look for `"unmatched":true`).
- Sender shows the From-header name ("Instapaper"), not the amazonses bounce address.
- Old version for rollback: `9cedd877-0d42-490e-82b3-3ffbec777a19` (`npx wrangler rollback <id>`).
- Wrangler logged in via OAuth (account matches).

## Next steps
1. When Ren rebinds an alt, run `npx wrangler tail --format json` (pretty + pipe buffers) and check.
2. Check Discord shows `🔑 Code`. If not, read the body snippet and tighten `findCode()`.
3. Optional: move the webhook from a plain var to a real secret (see decisions).

## Open problems
- REAL test passed: Canva signup code to codetest1@devloop.store -> worker found 506845 (2026-12-01).
- Fake test passed on the Moonton code layout. Not yet seen: a real Moonton email (account center only opens in-game).

## Decisions and lessons (keep)
- Every email is forwarded FIRST to a Gmail copy (secret `FORWARD_TO`, the verified
  Email Routing destination), then parsed. Forward failure posts "📮 Gmail copy failed". Live-tested 2026-12-02: Hora saw the copy in the Gmail inbox.
- findCode strips dates, times, IPs and skips 19xx/20xx years. Bug 2026-12-02: a no-code
  "LoginNotRegister" email posted "2026" from "Server time". Test case kept in test/moonton-code.mjs.
- Deploy keeps existing secrets and email routing; only the code changes.
- `DISCORD_WEBHOOK_URL` is a PLAIN dashboard var, not a secret (`secret list` is empty).
  `keep_vars: true` in `wrangler.jsonc` stops deploy from deleting it. Do not remove that line.

## Where to look
- `src/worker.js` `findCode()`, `README.md` "Immediate task".
