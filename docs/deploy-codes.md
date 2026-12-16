# Deploy Devloop Email Codes (`@devloop.store`)

This guide deploys the `verification-link-parser` Worker with `CODES_KV` and writes the API settings into `RobotApp\.env` and `ClipMaker\.env`.

## Before You Start

- Do not edit DNS, MX, or Email Routing rules in Cloudflare.
- Do not remove `"keep_vars": true` from `wrangler.jsonc`. That flag keeps `DISCORD_WEBHOOK_URL` on deploy.
- Never print or commit `DEVLOOP_API_TOKEN` or `.env` files.

## Step 1: Run the Offline Dry Run (Optional)

Run this command to check Node, Wrangler, `wrangler.jsonc`, all 107 offline tests, and `.env` safety without Cloudflare login:

```powershell
Set-Location C:\Users\child\PROJECTS\Devloop-devloop-codes
powershell -ExecutionPolicy Bypass -File .\tools\deploy_codes.ps1 -DryRun
```

## Step 2: Log In to Cloudflare Once

Run this command and finish the login in your browser:

```powershell
Set-Location C:\Users\child\PROJECTS\Devloop-devloop-codes
npx wrangler login
```

## Step 3: Run the Setup and Deploy Script

Run this command once:

```powershell
powershell -ExecutionPolicy Bypass -File .\tools\deploy_codes.ps1
```

The script does all five steps automatically:

1. Checks your Cloudflare login matches account `8a257295c7290e884d1018b1a7403682` and runs `npm test`.
2. Creates (or reuses) the `CODES_KV` namespace and saves its ID in `wrangler.jsonc`.
3. Generates a random 256-bit `DEVLOOP_API_TOKEN` locally and uploads it to Cloudflare via stdin without printing it.
4. Deploys `verification-link-parser` and writes `DEVLOOP_API_URL` and `DEVLOOP_API_TOKEN` straight into `C:\Users\child\PROJECTS\RobotApp\.env` and `C:\Users\child\PROJECTS\ClipMaker\.env`.
5. Runs a live self-test (`401` on wrong token, `404` on empty alias, KV write -> `200` code match) and deletes the test key.

## Step 4: Save the Updated `wrangler.jsonc`

Commit only `wrangler.jsonc` (the `CODES_KV` ID is not a secret):

```powershell
git add wrangler.jsonc
git commit -m "chore(worker): bind CODES_KV namespace id" -- wrangler.jsonc
git push origin feat/devloop-email-codes
```

## Optional Real-Email Check

Send one email from Gmail to a fresh address such as `smoke.oak41@devloop.store` with body `Your verification code is 492817`.
Confirm that Discord shows the code and your Gmail copy arrives.
Then test the Python reader from `C:\Users\child\PROJECTS\RobotApp-devloop-codes`:

```powershell
.\.venv\Scripts\python.exe -c "from robotapp.login.devloop import DevloopCodeReader; print(DevloopCodeReader.poll_fresh_code(email='smoke.oak41@devloop.store', app='', wait_s=5))"
```

## Rollback

If anything looks wrong, roll back the Worker to the previous live version:

```powershell
npx wrangler rollback d7b2862c-5aeb-4fea-99fa-0ac6d2b16136
```
