Status: waiting
Needs user: Ren will test a rebind later, on another alt
Updated: 2026-11-30 23:30
Agent: Claude desktop app (Code tab), Opus 5.5

## Goal and why
Deploy `src/worker.js` (adds 6-digit code extraction for MLBB rebind emails).
The old worker only clicked links, so rebind codes got lost.

## Current state
- Live: version `c3ec42c5-0205-44ef-a6f0-8f0c541fe237` (code extraction + clean Discord messages).
- Unmatched emails (newsletters) post NOTHING in Discord (Hora's choice); links + body snippet go to logs.
  Exception: an unmatched Moonton/Mobile Legends email still posts a warning + body snippet.
  To debug a missed code, read `npx wrangler tail` (look for `"unmatched":true`).
- Sender shows the From-header name ("Instapaper"), not the amazonses bounce address.
- Old version for rollback: `9cedd877-0d42-490e-82b3-3ffbec777a19` (`npx wrangler rollback <id>`).
- Wrangler logged in via OAuth (account matches).

## Next steps
1. Run `npx wrangler tail --format pretty`, Ren resends one rebind email.
2. Check Discord shows `🔑 Code`. If not, read the body snippet and tighten `findCode()`.
3. Optional: move the webhook from a plain var to a real secret (see decisions).

## Open problems
- `findCode()` scans text that still holds URLs and 4-digit numbers (years). It can pick a wrong number. Check with the real email.

## Decisions and lessons (keep)
- Deploy keeps existing secrets and email routing; only the code changes.
- `DISCORD_WEBHOOK_URL` is a PLAIN dashboard var, not a secret (`secret list` is empty).
  `keep_vars: true` in `wrangler.jsonc` stops deploy from deleting it. Do not remove that line.

## Where to look
- `src/worker.js` `findCode()`, `README.md` "Immediate task".
