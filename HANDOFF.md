# HANDOFF — devloop.store mail worker

Cloudflare Email Worker `verification-link-parser` for `*@devloop.store`.
It finds verification links or codes in emails, acts on them, and reports to Discord.
Full background: `README.md`. MLBB API notes: `docs/mlbb-reverse-engineering.md`.

## Rules
- Call the user Hora (or Horali). Use plain, simple language.
- Never write secrets here (Discord webhook, API tokens).
- Commit small, Conventional Commits, push to `main` (GitHub `Horali`, private).

## Key facts
- Account id `8a257295c7290e884d1018b1a7403682`, zone `devloop.store` id `7ab0f1f3bd986bc9c397dd6bbc5a5134`.
- Bindings: `BROWSER` (Browser Rendering), var `DISCORD_WEBHOOK_URL`, secret `FORWARD_TO` (Gmail copy).
- Email routing lives in the dashboard: `admin@` → Gmail, catch-all → worker.
- The worker stores no emails. Catch codes live: deploy first, then resend.

## Commands
- `npx wrangler deploy` — push the worker.
- `npx wrangler tail --format pretty` — live logs.
- `npx wrangler secret list` — check the secret exists.

## Active tasks
- Deploy the code-extraction version and test a rebind email → `handoffs/deploy-code-worker.md`
- Devloop `@devloop.store` KV code API + TikTok/Instagram email integration (branch `feat/devloop-email-codes`, Status: `waiting` on `wrangler login` deploy; pointer to `../RobotApp/handoffs/devloop-email-codes.md`).

## Where to look
- `src/worker.js` — all logic (`findCode()` for codes, `mlbbDirect()` for MLBB activation).
