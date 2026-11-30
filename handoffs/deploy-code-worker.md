Status: active
Needs user: Cloudflare login (wrangler login in the browser)
Updated: 2026-11-30 22:40
Agent: Claude desktop app (Code tab), Opus 5.5

## Goal and why
Deploy `src/worker.js` (adds 6-digit code extraction for MLBB rebind emails).
The deployed worker only clicks links, so rebind codes get lost.

## Current state
- Repo set up from `devloop-mailworker.zip`. Git started on `main`.
- Wrangler installed locally (`npx wrangler`). Not logged in yet. Not deployed yet.

## Next steps
1. Log in: `npx wrangler login`, Hora clicks Allow in the browser.
2. `npx wrangler deploy`.
3. `npx wrangler secret list`; if `DISCORD_WEBHOOK_URL` is missing, Hora pastes it via `secret put`.
4. Run `npx wrangler tail --format pretty`, Ren resends one rebind email.
5. Check Discord shows `🔑 Code`. If not, read the body snippet and tighten `findCode()`.

## Open problems
- `findCode()` scans text that still holds URLs and 4-digit numbers (years). It can pick a wrong number. Check with the real email.

## Decisions and lessons (keep)
- Deploy keeps existing secrets and email routing; only the code changes.

## Where to look
- `src/worker.js` `findCode()`, `README.md` "Immediate task".
