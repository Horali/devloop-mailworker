# Mobile Legends (Moonton) — how the email flows were reverse-engineered

## Activation / registration (link-based) — SOLVED, fast path live

**The email** contains a plain-text fallback link (alongside a SendCloud-wrapped
"Activate now" button):

```
https://mtacc.mobilelegends.com/v2.1/inemail/activation?ext=<long token>&l=en&u=<base64 email>&v=
```

In Gmail it's wrapped in a SendCloud click-tracker (`sctrack.sendcloud.net/...`) that
302-redirects to the real link. Normal.

**The page does nothing on its own** — it's a Vue shell. Its JS sends ONE request,
found by recording the full network log of a real activation inside the headless
browser:

```
POST https://accountmtapi.mobilelegends.com/
Content-Type: application/json
(no auth / cookies / custom headers; Origin+Referer = https://mtacc.mobilelegends.com)

{
  "op": "create",
  "sign": "<32-char md5 hex>",
  "params": { "account": "<email = base64-decoded u>", "md5pwd": "", "ext": "<ext from link>",
              "custom_account": "", "app_id": "", "pre_guid": "", "role_id": "", "country": "" },
  "lang": "<l from link>"
}
```

**`sign` recipe (no secret key):**

```
sign = md5( params sorted alphabetically by key as "k=v&k=v…"  +  "&op=create" )
```

Example input string:
`account=x@devloop.store&app_id=&country=&custom_account=&ext=<ext>&md5pwd=&pre_guid=&role_id=&op=create`

**Verified:**
- recipe reproduced the real captured `sign` exactly
- wrong sign → `code 1015 Error_SignConflict`
- right sign on an already-active account → `code 1001 Error_AccountExist` (so the sign passed)
- success → `{"code":0,"message":"Error_Success"}`
- Workers compute MD5 natively: `crypto.subtle.digest('MD5', …)`

The worker uses this directly (`mlbbDirect()` in `src/worker.js`): ~1 s, no browser.
`code 0` = activated, `1001` = already active (both treated as done). Anything else
falls back to the headless browser.

## Rebind (code-based) — being handled now

The "Moonton Account - Rebind" email does **not** contain a clickable confirmation
link — only a SendCloud open-tracker pixel (`/track/open2/….gif`) and an
`/track/unsubscribe2.do` link. The actual confirmation is a **6-digit code** in the
body. The old worker had no code extraction, so it reported "no verification link
found" and dropped the code.

The new `findCode()` in `src/worker.js` extracts that code and posts it to Discord.

**TODO once a real rebind email is captured:** confirm the exact wording/format of the
code in the body (deploy the new worker, resend a rebind, read the Discord message —
or the body snippet if the code isn't matched — and tighten `findCode` if needed).
If MLBB rebind also has a direct "confirm code" API (like activation has), capture that
request the same way (record the network log of a real rebind in the headless browser)
and add a direct fast path.

## How to capture a request again (method)
Deploy a temporary `fetch` handler on the worker that opens a given URL in the
`BROWSER` binding with `Network.enable`, collects `Network.requestWillBeSent` /
`responseReceived` / `getResponseBody` events, and returns them as JSON. POST a real
(unused) link to it once, read the captured requests, then remove the temporary
handler. (This is how the activation POST above was found.)
