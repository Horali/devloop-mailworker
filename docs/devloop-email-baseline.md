# Devloop Email Baseline

Recorded on branch `feat/devloop-email-codes` before any code changes.

## Measure command

```powershell
Set-Location C:\Users\child\PROJECTS\Devloop-devloop-codes
npm test
```

## Baseline results (2026-12-15)

- Exit code: `0`
- `test/moonton-code.mjs src/worker.js`: `5/5` passed (`all passed`).
- `test/messages.mjs src/worker.js`: `5/5` scenarios ran and passed (`newsletter`, `mlbb code`, `moonton no code`, `link`, `gmail copy fails`).
