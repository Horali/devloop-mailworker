We're continuing a project that lives in this folder (`projects/devloop`). Read
`README.md` and `docs/mlbb-reverse-engineering.md` first — they have the full context.

Quick version: this is a **Cloudflare Email Worker** for the domain **devloop.store**.
Every email to `*@devloop.store` hits the worker (`src/worker.js`); it finds the
verification **link or code** in the email, acts on it (for Mobile Legends it calls
Moonton's activation API directly), and reports to a Discord channel. It's used to
auto-handle Mobile Legends (Moonton) account registration and rebind emails.

**About me:** call me **Hora** (or Horali), never any other name. Explain things in
plain, everyday language — I don't want notation-heavy explanations. When you change
code, tell me what changed and why in simple terms.

**Where things stand:**
- The worker currently DEPLOYED on Cloudflare is an OLD version that only clicks links.
- `src/worker.js` in this folder is the NEW version that also extracts 6-digit OTP /
  rebind codes (MLBB "Rebind" emails send a code, not a link — that's the bug we're fixing).
- The new version is NOT deployed yet.

**What I need first:**
1. Set this up as a proper git repo if it isn't one, and make an initial commit.
2. Get `wrangler` working here (`npm install`, then `wrangler login` or a
   `CLOUDFLARE_API_TOKEN` — tell me exactly what to do; I'll handle the login).
3. Deploy `src/worker.js` with `wrangler deploy`.
4. Set the Discord webhook secret if it isn't set: `wrangler secret put DISCORD_WEBHOOK_URL`.
5. Then I'll have my friend Ren resend a Mobile Legends rebind email, and we watch
   `wrangler tail` together to confirm the code shows up in Discord as `🔑 123456`.
   If it doesn't match, we read the body snippet it posts and tighten `findCode()`.

Key facts you'll need (also in README):
- Worker name: `verification-link-parser`
- Cloudflare account id: `8a257295c7290e884d1018b1a7403682`
- Zone `devloop.store` id: `7ab0f1f3bd986bc9c397dd6bbc5a5134`
- Bindings: `BROWSER` (Browser Rendering) + secret `DISCORD_WEBHOOK_URL`
- The worker does NOT store emails, so codes can only be caught live — deploy first,
  then resend.

Start by reading the two docs and telling me, in plain language, your plan for getting
the new version deployed.
