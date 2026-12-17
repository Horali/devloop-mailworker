<#
.SYNOPSIS
    Sets up and deploys the Devloop @devloop.store verification-code Worker after `npx wrangler login`.

.DESCRIPTION
    Live mode (after the owner runs `npx wrangler login` once):
      1. Runs preflight checks (Node, Wrangler, wrangler.jsonc safety incl. keep_vars=true, worker tests, .env gitignore).
      2. Confirms Cloudflare login matches the expected account ID (never calls `wrangler login`).
      3. Reuses or creates the `CODES_KV` namespace and writes its ID into `wrangler.jsonc`.
      4. Generates a local 256-bit `DEVLOOP_API_TOKEN` (never printed), uploads it via stdin to
         `wrangler secret put DEVLOOP_API_TOKEN`, deploys the Worker, and writes `DEVLOOP_API_URL`
         and `DEVLOOP_API_TOKEN` directly into RobotApp/.env and ClipMaker/.env without displaying secrets.
      5. Runs a live self-test: 401 on wrong token, 404 on empty alias, KV put -> 200 code match, then KV delete.

    Dry-run mode (`-DryRun`):
      Runs every offline check without Cloudflare login, without mutating `wrangler.jsonc`,
      without reading or editing `.env` files, and without deploying.

.EXAMPLE
    powershell -ExecutionPolicy Bypass -File .\tools\deploy_codes.ps1 -DryRun
.EXAMPLE
    powershell -ExecutionPolicy Bypass -File .\tools\deploy_codes.ps1
#>

[CmdletBinding()]
param(
    [switch]$DryRun,
    [string]$RepoRoot = "",
    [string]$ConfigPath = "",
    [string]$RobotAppEnv = "C:\Users\child\PROJECTS\RobotApp\.env",
    [string]$ClipMakerEnv = "C:\Users\child\PROJECTS\ClipMaker\.env",
    [string]$WorkerUrl = "",
    [string]$WranglerJs = "",
    [string]$ExpectedAccountId = "8a257295c7290e884d1018b1a7403682",
    [string]$ExpectedWorkerName = "verification-link-parser",
    [switch]$SkipTests,
    [switch]$SkipSelfTest,
    [switch]$SkipGitIgnoreCheck,
    [switch]$AllowLoopbackUrl
)

Set-StrictMode -Version Latest
$ErrorActionPreference = "Stop"

# ---------- output helpers (never pass secret values here) ----------
function Write-Step([string]$Msg) { Write-Host ("==> " + $Msg) }
function Write-Ok([string]$Msg)   { Write-Host ("  [OK]   " + $Msg) }
function Write-Warn([string]$Msg) { Write-Host ("  [WARN] " + $Msg) }
function Write-Fail([string]$Msg) { Write-Host ("  [FAIL] " + $Msg) }

function Strip-Ansi([string]$Text) {
    if ([string]::IsNullOrEmpty($Text)) { return "" }
    return [regex]::Replace($Text, '\x1B\[[0-9;]*[A-Za-z]', '')
}

function Scrub-Output([string]$Text, [string]$Secret) {
    if ([string]::IsNullOrEmpty($Text)) { return "" }
    $out = Strip-Ansi $Text
    if (-not [string]::IsNullOrEmpty($Secret)) {
        $out = $out.Replace($Secret, "[REDACTED]")
    }
    return $out
}

# ---------- JSONC parser (strips // and /* */ outside strings, and trailing commas) ----------
function ConvertFrom-Jsonc {
    param([Parameter(Mandatory = $true)][string]$Raw)

    $sb = New-Object System.Text.StringBuilder
    $inString = $false
    $escaped = $false
    $inLineComment = $false
    $inBlockComment = $false
    $len = $Raw.Length

    for ($i = 0; $i -lt $len; $i++) {
        $ch = $Raw[$i]
        $next = if ($i + 1 -lt $len) { $Raw[$i + 1] } else { [char]0 }

        if ($inLineComment) {
            if ($ch -eq "`r" -or $ch -eq "`n") {
                $inLineComment = $false
                [void]$sb.Append($ch)
            }
            continue
        }
        if ($inBlockComment) {
            if ($ch -eq '*' -and $next -eq '/') {
                $inBlockComment = $false
                $i++
            }
            continue
        }
        if ($inString) {
            [void]$sb.Append($ch)
            if ($escaped) {
                $escaped = $false
            } elseif ($ch -eq '\') {
                $escaped = $true
            } elseif ($ch -eq '"') {
                $inString = $false
            }
            continue
        }

        if ($ch -eq '"') {
            $inString = $true
            [void]$sb.Append($ch)
            continue
        }
        if ($ch -eq '/' -and $next -eq '/') {
            $inLineComment = $true
            $i++
            continue
        }
        if ($ch -eq '/' -and $next -eq '*') {
            $inBlockComment = $true
            $i++
            continue
        }
        [void]$sb.Append($ch)
    }

    $noComments = $sb.ToString()
    # Remove trailing commas before closing } or ] strictly OUTSIDE string literals.
    $cleanSb = New-Object System.Text.StringBuilder
    $inStr2 = $false
    $esc2 = $false
    $nLen = $noComments.Length
    for ($i = 0; $i -lt $nLen; $i++) {
        $c = $noComments[$i]
        if ($inStr2) {
            [void]$cleanSb.Append($c)
            if ($esc2) { $esc2 = $false }
            elseif ($c -eq '\') { $esc2 = $true }
            elseif ($c -eq '"') { $inStr2 = $false }
            continue
        }
        if ($c -eq '"') {
            $inStr2 = $true
            [void]$cleanSb.Append($c)
            continue
        }
        if ($c -eq ',') {
            $j = $i + 1
            while ($j -lt $nLen -and [char]::IsWhiteSpace($noComments[$j])) { $j++ }
            if ($j -lt $nLen -and ($noComments[$j] -eq '}' -or $noComments[$j] -eq ']')) {
                continue
            }
        }
        [void]$cleanSb.Append($c)
    }
    return ($cleanSb.ToString() | ConvertFrom-Json)
}

function Get-CodesKvIdFromConfig($CfgObj) {
    if ($null -eq $CfgObj) { return "" }
    $prop = $CfgObj.PSObject.Properties["kv_namespaces"]
    if ($null -eq $prop -or $null -eq $prop.Value) { return "" }
    foreach ($ns in @($prop.Value)) {
        if ($null -ne $ns -and $ns.binding -eq "CODES_KV") {
            $idStr = [string]$ns.id
            if ($idStr -match '^[0-9a-f]{32}$') {
                return $idStr
            }
        }
    }
    return ""
}

function Set-CodesKvInWranglerJsonc {
    param(
        [Parameter(Mandatory = $true)][string]$Path,
        [Parameter(Mandatory = $true)][string]$NamespaceId
    )
    if ($NamespaceId -notmatch '^[0-9a-f]{32}$') {
        throw "Refusing to write invalid CODES_KV namespace ID into wrangler.jsonc"
    }

    $raw = [System.IO.File]::ReadAllText($Path, [System.Text.Encoding]::UTF8)
    $eol = if ($raw.Contains("`r`n")) { "`r`n" } else { "`n" }

    # Case 1: active CODES_KV entry already exists (either binding-then-id or id-then-binding) -> replace its id in place.
    $uncommentedRe1 = '(?m)^(?![ \t]*//)(.*?"binding"\s*:\s*"CODES_KV"\s*,\s*"id"\s*:\s*")[^"]*(")'
    $uncommentedRe2 = '(?m)^(?![ \t]*//)(.*?"id"\s*:\s*")[^"]*("\s*,\s*"binding"\s*:\s*"CODES_KV")'
    if ([regex]::IsMatch($raw, $uncommentedRe1)) {
        $rxActive = New-Object System.Text.RegularExpressions.Regex($uncommentedRe1)
        $updated = $rxActive.Replace($raw, ('${1}' + $NamespaceId + '${2}'), 1)
    } elseif ([regex]::IsMatch($raw, $uncommentedRe2)) {
        $rxActive2 = New-Object System.Text.RegularExpressions.Regex($uncommentedRe2)
        $updated = $rxActive2.Replace($raw, ('${1}' + $NamespaceId + '${2}'), 1)
    } else {
        # Case 2: insert kv_namespaces right after `"keep_vars": true` (preserving optional inline comment),
        # replacing the commented placeholder if present.
        $keepVarsRe = '(?m)^([ \t]*"keep_vars"\s*:\s*true)(,?)([ \t]*(?://[^\r\n]*)?)\r?$'
        $kvMatch = [regex]::Match($raw, $keepVarsRe)
        if (-not $kvMatch.Success) {
            throw "Could not find `"keep_vars`": true in $Path; refusing to patch wrangler.jsonc automatically"
        }
        $trailingComma = if ($kvMatch.Groups[2].Value -eq ',') { ',' } else { '' }
        $rxKeep = New-Object System.Text.RegularExpressions.Regex($keepVarsRe)
        $updated = $rxKeep.Replace(
            $raw,
            ('${1},${3}' + $eol + '  "kv_namespaces": [{ "binding": "CODES_KV", "id": "' + $NamespaceId + '" }]' + $trailingComma + ($eol -replace "`n$", "")),
            1
        )
        # Drop the commented-out placeholder line so comments stay clean and accurate.
        $updated = [regex]::Replace(
            $updated,
            '(?m)^[ \t]*//[ \t]*"kv_namespaces"\s*:\s*\[\{\s*"binding"\s*:\s*"CODES_KV"[^\r\n]*(?:\r?\n)?',
            ''
        )
    }

    # Validate patched JSONC before writing.
    $parsed = ConvertFrom-Jsonc -Raw $updated
    if ($parsed.keep_vars -ne $true) {
        throw "Patched wrangler.jsonc lost keep_vars=true; aborting write"
    }
    if ((Get-CodesKvIdFromConfig $parsed) -ne $NamespaceId) {
        throw "Patched wrangler.jsonc did not parse expected CODES_KV id; aborting write"
    }

    $utf8NoBom = New-Object System.Text.UTF8Encoding($false)
    $tmp = "$Path.tmp.$PID." + (New-RandomHex 4)
    try {
        [System.IO.File]::WriteAllText($tmp, $updated, $utf8NoBom)
        [System.IO.File]::Copy($tmp, $Path, $true)
    } finally {
        if (Test-Path -LiteralPath $tmp) {
            Remove-Item -LiteralPath $tmp -Force -ErrorAction SilentlyContinue
        }
    }
}

# ---------- Process runner with clean stdin piping and argument quoting ----------
function Format-ProcessArg([string]$Arg) {
    if ($Arg.Length -eq 0) { return '""' }
    if ($Arg -notmatch '[\s"]') { return $Arg }
    $escaped = $Arg -replace '(\\*)"', '$1$1\"'
    $escaped = $escaped -replace '(\\+)$', '$1$1'
    return '"' + $escaped + '"'
}

function Invoke-Process {
    param(
        [Parameter(Mandatory = $true)][string]$FilePath,
        [string[]]$Arguments = @(),
        [Parameter(Mandatory = $true)][string]$WorkingDirectory,
        [string]$StdinText = $null,
        [int]$TimeoutMs = 120000
    )
    $psi = New-Object System.Diagnostics.ProcessStartInfo
    $psi.FileName = $FilePath
    $psi.Arguments = (($Arguments | ForEach-Object { Format-ProcessArg $_ }) -join ' ')
    $psi.WorkingDirectory = $WorkingDirectory
    $psi.UseShellExecute = $false
    $psi.RedirectStandardOutput = $true
    $psi.RedirectStandardError = $true
    $psi.RedirectStandardInput = ($null -ne $StdinText)
    $psi.CreateNoWindow = $true

    $proc = New-Object System.Diagnostics.Process
    $proc.StartInfo = $psi
    [void]$proc.Start()

    try {
        if ($null -ne $StdinText) {
            $proc.StandardInput.Write($StdinText)
            $proc.StandardInput.Flush()
            $proc.StandardInput.Close()
        }

        $stdoutTask = $proc.StandardOutput.ReadToEndAsync()
        $stderrTask = $proc.StandardError.ReadToEndAsync()
        if (-not $proc.WaitForExit($TimeoutMs)) {
            try { $proc.Kill() } catch {}
            throw "Subprocess timed out after ${TimeoutMs}ms: $FilePath"
        }
        $proc.WaitForExit()
        $stdout = $stdoutTask.GetAwaiter().GetResult()
        $stderr = $stderrTask.GetAwaiter().GetResult()
        $code = $proc.ExitCode
    } finally {
        $proc.Dispose()
    }

    return [PSCustomObject]@{
        ExitCode = $code
        StdOut   = $stdout
        StdErr   = $stderr
        Combined = ($stdout + "`n" + $stderr).Trim()
    }
}

function Invoke-Wrangler {
    param(
        [Parameter(Mandatory = $true)][string]$NodeExe,
        [Parameter(Mandatory = $true)][string]$WranglerEntry,
        [Parameter(Mandatory = $true)][string]$WorkDir,
        [Parameter(Mandatory = $true)][string[]]$Args,
        [string]$StdinText = $null
    )
    $fullArgs = @($WranglerEntry) + $Args
    return Invoke-Process -FilePath $NodeExe -Arguments $fullArgs -WorkingDirectory $WorkDir -StdinText $StdinText
}

# ---------- Crypto & .env helpers (never print token or .env contents) ----------
function New-RandomApiToken {
    $bytes = New-Object byte[] 32
    $rng = [System.Security.Cryptography.RandomNumberGenerator]::Create()
    try {
        $rng.GetBytes($bytes)
    } finally {
        $rng.Dispose()
    }
    return [Convert]::ToBase64String($bytes).TrimEnd('=').Replace('+', '-').Replace('/', '_')
}

function New-RandomHex([int]$ByteCount = 4) {
    $bytes = New-Object byte[] $ByteCount
    $rng = [System.Security.Cryptography.RandomNumberGenerator]::Create()
    try {
        $rng.GetBytes($bytes)
    } finally {
        $rng.Dispose()
    }
    return ([BitConverter]::ToString($bytes).Replace('-', '').ToLowerInvariant())
}

function New-RandomSixDigits {
    $bytes = New-Object byte[] 4
    $rng = [System.Security.Cryptography.RandomNumberGenerator]::Create()
    try {
        $rng.GetBytes($bytes)
    } finally {
        $rng.Dispose()
    }
    $n = [BitConverter]::ToUInt32($bytes, 0) % 900000 + 100000
    return $n.ToString("000000")
}

function Test-EnvPathGitIgnored([string]$EnvPath) {
    $dir = Split-Path -Parent $EnvPath
    $leaf = Split-Path -Leaf $EnvPath
    if (-not (Test-Path -LiteralPath $dir -PathType Container)) {
        return [PSCustomObject]@{ Ok = $false; Reason = "parent directory not found: $dir" }
    }
    $gitCmd = Get-Command git -ErrorAction SilentlyContinue
    if ($null -eq $gitCmd) {
        return [PSCustomObject]@{ Ok = $false; Reason = "git not found on PATH" }
    }
    # Fail closed if the .env file is ALREADY tracked in git (even if listed in .gitignore via `git add -f`).
    $tracked = Invoke-Process -FilePath $gitCmd.Source -Arguments @("ls-files", "--error-unmatch", "--", $leaf) -WorkingDirectory $dir
    if ($tracked.ExitCode -eq 0) {
        return [PSCustomObject]@{ Ok = $false; Reason = "$leaf is ALREADY tracked by git in $dir; untrack it before writing secrets" }
    }
    $res = Invoke-Process -FilePath $gitCmd.Source -Arguments @("check-ignore", "-q", "--", $leaf) -WorkingDirectory $dir
    if ($res.ExitCode -eq 0) {
        return [PSCustomObject]@{ Ok = $true; Reason = "gitignored" }
    }
    return [PSCustomObject]@{ Ok = $false; Reason = "$leaf is NOT gitignored in $dir" }
}

function Update-DotEnvSecretSilently {
    param(
        [Parameter(Mandatory = $true)][string]$EnvPath,
        [Parameter(Mandatory = $true)][string]$ApiUrl,
        [Parameter(Mandatory = $true)][string]$ApiToken
    )
    if ($ApiUrl -match '[\r\n]' -or $ApiToken -match '[\r\n\s]' -or [string]::IsNullOrWhiteSpace($ApiToken)) {
        throw "Refusing to write malformed URL or token into .env"
    }
    $parent = Split-Path -Parent $EnvPath
    if (-not (Test-Path -LiteralPath $parent -PathType Container)) {
        throw "Target .env directory does not exist: $parent"
    }

    $utf8NoBom = New-Object System.Text.UTF8Encoding($false)
    $lines = New-Object 'System.Collections.Generic.List[string]'
    if (Test-Path -LiteralPath $EnvPath -PathType Leaf) {
        $existing = [System.IO.File]::ReadAllLines($EnvPath, [System.Text.Encoding]::UTF8)
        foreach ($l in $existing) {
            [void]$lines.Add($l)
        }
    }

    $outLines = New-Object 'System.Collections.Generic.List[string]'
    $sawUrl = $false
    $sawTok = $false
    foreach ($l in $lines) {
        if ($l -match '^\s*DEVLOOP_API_URL\s*=') {
            if (-not $sawUrl) {
                [void]$outLines.Add("DEVLOOP_API_URL=$ApiUrl")
                $sawUrl = $true
            }
        } elseif ($l -match '^\s*DEVLOOP_API_TOKEN\s*=') {
            if (-not $sawTok) {
                [void]$outLines.Add("DEVLOOP_API_TOKEN=$ApiToken")
                $sawTok = $true
            }
        } else {
            [void]$outLines.Add($l)
        }
    }
    if (-not $sawUrl) { [void]$outLines.Add("DEVLOOP_API_URL=$ApiUrl") }
    if (-not $sawTok) { [void]$outLines.Add("DEVLOOP_API_TOKEN=$ApiToken") }

    $content = (($outLines.ToArray()) -join "`n") + "`n"
    $tmp = "$EnvPath.devloop.tmp.$PID." + (New-RandomHex 4)
    try {
        [System.IO.File]::WriteAllText($tmp, $content, $utf8NoBom)
        [System.IO.File]::Copy($tmp, $EnvPath, $true)
    } finally {
        if (Test-Path -LiteralPath $tmp) {
            Remove-Item -LiteralPath $tmp -Force -ErrorAction SilentlyContinue
        }
    }
}

function Test-DotEnvHasKeysSilently([string]$EnvPath) {
    if (-not (Test-Path -LiteralPath $EnvPath -PathType Leaf)) { return $false }
    $hasUrl = $false
    $hasTok = $false
    foreach ($line in [System.IO.File]::ReadAllLines($EnvPath, [System.Text.Encoding]::UTF8)) {
        if ($line -match '^\s*DEVLOOP_API_URL\s*=\s*\S+') { $hasUrl = $true }
        if ($line -match '^\s*DEVLOOP_API_TOKEN\s*=\s*\S+') { $hasTok = $true }
    }
    return ($hasUrl -and $hasTok)
}

function Invoke-CodeApiRequest {
    param(
        [Parameter(Mandatory = $true)][string]$Url,
        [Parameter(Mandatory = $true)][string]$BearerToken
    )
    $req = [System.Net.HttpWebRequest]::Create($Url)
    $req.Method = "GET"
    $req.Timeout = 15000
    $req.AllowAutoRedirect = $false
    $req.Headers.Add("Authorization", "Bearer $BearerToken")
    $req.Accept = "application/json"

    try {
        $resp = [System.Net.HttpWebResponse]$req.GetResponse()
        try {
            $sr = New-Object System.IO.StreamReader($resp.GetResponseStream(), [System.Text.Encoding]::UTF8)
            $body = $sr.ReadToEnd()
            $sr.Dispose()
            return [PSCustomObject]@{ StatusCode = [int]$resp.StatusCode; Body = $body }
        } finally {
            $resp.Close()
        }
    } catch [System.Net.WebException] {
        $errResp = $_.Exception.Response
        if ($null -ne $errResp) {
            $httpResp = [System.Net.HttpWebResponse]$errResp
            try {
                $sr = New-Object System.IO.StreamReader($httpResp.GetResponseStream(), [System.Text.Encoding]::UTF8)
                $body = $sr.ReadToEnd()
                $sr.Dispose()
                return [PSCustomObject]@{ StatusCode = [int]$httpResp.StatusCode; Body = $body }
            } finally {
                $httpResp.Close()
            }
        }
        throw
    }
}

function Test-ValidWorkerUrl([string]$Url, [bool]$AllowLoopback) {
    if ([string]::IsNullOrWhiteSpace($Url) -or $Url -match '[\r\n]') { return $false }
    $uri = $null
    if (-not [System.Uri]::TryCreate($Url.Trim(), [System.UriKind]::Absolute, [ref]$uri)) {
        return $false
    }
    if (-not [string]::IsNullOrEmpty($uri.UserInfo) -or -not [string]::IsNullOrEmpty($uri.Query) -or -not [string]::IsNullOrEmpty($uri.Fragment)) {
        return $false
    }
    if ($uri.AbsolutePath -ne '/' -and $uri.AbsolutePath -ne '') {
        return $false
    }
    if ($uri.Scheme -eq "https" -and $uri.Host -match '(?i)^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)*\.(?:workers\.dev|devloop\.store)$') {
        return $true
    }
    if ($AllowLoopback -and $uri.Scheme -eq "http" -and ($uri.Host -eq "127.0.0.1" -or $uri.Host -eq "localhost")) {
        return $true
    }
    return $false
}

# ==================== MAIN ====================
$token = $null
$selfTestAlias = ""
$selfTestKvId = ""
$selfTestKeyWritten = $false
$selfTestTempFile = ""
$nodeExe = $null
$wranglerEntry = $null
$resolvedRoot = ""

try {
    if ($ExpectedAccountId -notmatch '^[0-9a-f]{32}$') {
        throw "ExpectedAccountId must be a 32-hex Cloudflare account ID; refusing to proceed."
    }
    if (-not [string]::IsNullOrWhiteSpace($WorkerUrl) -and -not (Test-ValidWorkerUrl -Url $WorkerUrl.Trim().TrimEnd('/') -AllowLoopback ([bool]$AllowLoopbackUrl))) {
        throw "Invalid -WorkerUrl: must be a valid https://*.workers.dev (or *.devloop.store) origin with no path/query."
    }

    $resolvedRoot = if ([string]::IsNullOrWhiteSpace($RepoRoot)) {
        (Resolve-Path (Join-Path $PSScriptRoot "..")).Path
    } else {
        (Resolve-Path $RepoRoot).Path
    }
    $resolvedConfig = if ([string]::IsNullOrWhiteSpace($ConfigPath)) {
        Join-Path $resolvedRoot "wrangler.jsonc"
    } else {
        (Resolve-Path $ConfigPath).Path
    }
    $workerJs = Join-Path $resolvedRoot "src\worker.js"

    $banner = if ($DryRun) {
        "Devloop code worker preflight (DRY RUN - no Cloudflare changes, no .env edits)"
    } else {
        "Devloop code worker deploy and setup"
    }
    Write-Step $banner

    # 1. Check Node and local Wrangler
    $nodeCmd = Get-Command node -ErrorAction SilentlyContinue
    if ($null -eq $nodeCmd) { throw "node was not found on PATH." }
    $nodeExe = $nodeCmd.Source
    $nodeVer = (Invoke-Process -FilePath $nodeExe -Arguments @("--version") -WorkingDirectory $resolvedRoot).StdOut.Trim()
    Write-Ok "Node: $nodeVer"

    $wranglerEntry = if (-not [string]::IsNullOrWhiteSpace($WranglerJs)) {
        (Resolve-Path $WranglerJs).Path
    } else {
        Join-Path $resolvedRoot "node_modules\wrangler\bin\wrangler.js"
    }
    if (-not (Test-Path -LiteralPath $wranglerEntry -PathType Leaf)) {
        throw "Local Wrangler entry not found at $wranglerEntry. Run npm install in $resolvedRoot first."
    }
    $wVerRes = Invoke-Wrangler -NodeExe $nodeExe -WranglerEntry $wranglerEntry -WorkDir $resolvedRoot -Args @("--version")
    if ($wVerRes.ExitCode -ne 0) {
        throw "wrangler --version failed (exit $($wVerRes.ExitCode)): $($wVerRes.Combined)"
    }
    Write-Ok "Wrangler: $($wVerRes.StdOut.Trim())"

    # 2. Check wrangler.jsonc and src/worker.js
    if (-not (Test-Path -LiteralPath $resolvedConfig -PathType Leaf)) { throw "Missing $resolvedConfig" }
    if (-not (Test-Path -LiteralPath $workerJs -PathType Leaf)) { throw "Missing $workerJs" }

    $cfgRaw = [System.IO.File]::ReadAllText($resolvedConfig, [System.Text.Encoding]::UTF8)
    $cfg = ConvertFrom-Jsonc -Raw $cfgRaw
    if ($cfg.name -ne $ExpectedWorkerName) {
        throw "wrangler.jsonc name is '$($cfg.name)', expected '$ExpectedWorkerName'"
    }
    if ($cfg.main -ne "src/worker.js") {
        throw "wrangler.jsonc main is '$($cfg.main)', expected 'src/worker.js'"
    }
    if ($cfg.account_id -ne $ExpectedAccountId) {
        throw "wrangler.jsonc account_id is '$($cfg.account_id)', expected '$ExpectedAccountId'"
    }
    if ($cfg.keep_vars -ne $true) {
        throw "wrangler.jsonc MUST have `"keep_vars`": true so deploy does not delete DISCORD_WEBHOOK_URL."
    }
    if ($null -eq $cfg.browser -or $cfg.browser.binding -ne "BROWSER") {
        throw "wrangler.jsonc must preserve the BROWSER binding."
    }
    $existingKvId = Get-CodesKvIdFromConfig $cfg
    Write-Ok "wrangler.jsonc valid (name=$($cfg.name), account=$($cfg.account_id), keep_vars=true, browser=BROWSER)"
    if ($existingKvId) {
        Write-Ok "CODES_KV already bound in wrangler.jsonc: $existingKvId"
    } else {
        Write-Warn "CODES_KV not bound in wrangler.jsonc yet (live run will create or reuse it and patch wrangler.jsonc)."
    }

    $workerSrc = [System.IO.File]::ReadAllText($workerJs, [System.Text.Encoding]::UTF8)
    foreach ($needle in @("async email(", "async fetch(", "DEVLOOP_API_TOKEN", "CODES_KV", "'/code'")) {
        if (-not $workerSrc.Contains($needle)) {
            throw "src/worker.js is missing expected symbol: $needle"
        }
    }
    Write-Ok "src/worker.js exports email + fetch /code handler with DEVLOOP_API_TOKEN and CODES_KV checks"

    # 3. Run worker unit tests unless skipped
    if (-not $SkipTests) {
        Write-Step "Running Devloop worker test suite"
        $testRes = Invoke-Process -FilePath $nodeExe -Arguments @("--no-warnings", "test/run-all.mjs") -WorkingDirectory $resolvedRoot
        if ($testRes.ExitCode -ne 0) {
            throw "Worker tests failed (exit $($testRes.ExitCode)):`n$($testRes.Combined)"
        }
        $summaryLine = ($testRes.StdOut -split "`r?`n" | Where-Object { $_ -match '^TOTAL PASS:' } | Select-Object -Last 1)
        Write-Ok "Worker tests passed ($summaryLine)"
    } else {
        Write-Warn "Skipped worker tests (-SkipTests)"
    }

    # 4. Verify target .env paths & gitignore status (NEVER reading .env values)
    Write-Step "Checking target .env paths (read-only, no secret access)"
    $envTargets = @(
        [PSCustomObject]@{ Label = "RobotApp";  Path = $RobotAppEnv },
        [PSCustomObject]@{ Label = "ClipMaker"; Path = $ClipMakerEnv }
    )
    foreach ($t in $envTargets) {
        $parentDir = Split-Path -Parent $t.Path
        if (-not (Test-Path -LiteralPath $parentDir -PathType Container)) {
            throw "$($t.Label) folder not found: $parentDir"
        }
        if (-not $SkipGitIgnoreCheck) {
            $gi = Test-EnvPathGitIgnored $t.Path
            if (-not $gi.Ok) {
                throw "$($t.Label) safety stop: $($gi.Reason)"
            }
        }
        $existsText = if (Test-Path -LiteralPath $t.Path -PathType Leaf) { "exists (will update in place)" } else { "not created yet (will create)" }
        Write-Ok "$($t.Label) .env: $($t.Path) [$existsText, gitignored]"
    }

    # 5. Check Cloudflare Wrangler auth (non-interactive; never calls wrangler login)
    Write-Step "Checking Cloudflare Wrangler auth (read-only whoami)"
    $whoami = Invoke-Wrangler -NodeExe $nodeExe -WranglerEntry $wranglerEntry -WorkDir $resolvedRoot -Args @("whoami")
    $whoamiClean = Strip-Ansi $whoami.Combined
    $authed = ($whoami.ExitCode -eq 0) -and ($whoamiClean -notmatch 'You are not authenticated')
    $acctBoundaryRe = '(?i)(?<![0-9a-f])' + [regex]::Escape($ExpectedAccountId) + '(?![0-9a-f])'
    $accountMatched = $authed -and [regex]::IsMatch($whoamiClean, $acctBoundaryRe)

    if ($DryRun) {
        if ($accountMatched) {
            Write-Ok "Wrangler is authenticated and sees expected account $ExpectedAccountId."
        } elseif ($authed) {
            Write-Warn "Wrangler is authenticated, but expected account $ExpectedAccountId was not seen in whoami output."
        } else {
            Write-Warn "Wrangler is not logged in yet. Run once before live deploy: npx wrangler login"
        }

        Write-Step "Dry-run plan (no changes made)"
        Write-Host "  1. Run once: npx wrangler login"
        Write-Host "  2. Run:      powershell -ExecutionPolicy Bypass -File .\tools\deploy_codes.ps1"
        Write-Host "     - Reuses or creates KV namespace CODES_KV and updates wrangler.jsonc (preserving keep_vars=true)."
        Write-Host "     - Generates a 256-bit DEVLOOP_API_TOKEN locally (never printed) and pipes it to wrangler secret put."
        Write-Host "     - Deploys verification-link-parser and discovers its https://*.workers.dev URL."
        Write-Host "     - Writes DEVLOOP_API_URL and DEVLOOP_API_TOKEN straight into RobotApp\.env and ClipMaker\.env."
        Write-Host "     - Runs a live self-test (401 wrong token, 404 empty alias, KV put -> 200 code match, KV delete)."
        Write-Ok "DRY RUN PASSED."
        exit 0
    }

    if (-not $authed) {
        Write-Fail "Wrangler is not logged in."
        Write-Host "  Run this once, complete the browser login, then re-run this script:"
        Write-Host "    cd $resolvedRoot"
        Write-Host "    npx wrangler login"
        exit 1
    }
    if (-not $accountMatched) {
        throw "Cloudflare login does not match expected account ID $ExpectedAccountId. Stopping to avoid deploying to the wrong account."
    }
    Write-Ok "Wrangler authenticated for account $ExpectedAccountId"

    # 6. Create or reuse CODES_KV namespace
    Write-Step "Ensuring CODES_KV namespace exists"
    $kvId = $existingKvId
    if (-not $kvId) {
        $listRes = Invoke-Wrangler -NodeExe $nodeExe -WranglerEntry $wranglerEntry -WorkDir $resolvedRoot -Args @("kv", "namespace", "list", "--config", $resolvedConfig)
        $listClean = Strip-Ansi $listRes.StdOut
        if ($listRes.ExitCode -eq 0 -and -not [string]::IsNullOrWhiteSpace($listClean)) {
            $jsonStart = $listClean.IndexOf('[')
            $jsonEnd = $listClean.LastIndexOf(']')
            if ($jsonStart -ge 0 -and $jsonEnd -gt $jsonStart) {
                try {
                    $nsList = ($listClean.Substring($jsonStart, $jsonEnd - $jsonStart + 1) | ConvertFrom-Json)
                    foreach ($ns in @($nsList)) {
                        if ($ns.title -eq "$ExpectedWorkerName-CODES_KV" -or $ns.title -eq "CODES_KV") {
                            if ([string]$ns.id -match '^[0-9a-f]{32}$') {
                                $kvId = [string]$ns.id
                                Write-Ok "Reusing existing CODES_KV namespace '$($ns.title)': $kvId"
                                break
                            }
                        }
                    }
                } catch {
                    # Fall through to namespace create if list output was not JSON.
                }
            }
        }
    }
    if (-not $kvId) {
        $createRes = Invoke-Wrangler -NodeExe $nodeExe -WranglerEntry $wranglerEntry -WorkDir $resolvedRoot -Args @("kv", "namespace", "create", "CODES_KV", "--config", $resolvedConfig)
        $createOut = Strip-Ansi $createRes.Combined
        if ($createRes.ExitCode -ne 0) {
            throw "wrangler kv namespace create CODES_KV failed (exit $($createRes.ExitCode)):`n$createOut"
        }
        $m = [regex]::Match($createOut, '"id"\s*:\s*"([0-9a-f]{32})"')
        if (-not $m.Success) {
            $m = [regex]::Match($createOut, '\bid\s*=\s*"?([0-9a-f]{32})"?')
        }
        if (-not $m.Success) {
            throw "Created CODES_KV, but could not parse its 32-hex ID from wrangler output:`n$createOut"
        }
        $kvId = $m.Groups[1].Value
        Write-Ok "Created CODES_KV namespace: $kvId"
    }

    if ($existingKvId -ne $kvId) {
        Set-CodesKvInWranglerJsonc -Path $resolvedConfig -NamespaceId $kvId
        Write-Ok "Updated $resolvedConfig with CODES_KV id $kvId (keep_vars=true verified)"
    }
    $selfTestKvId = $kvId

    # 7. Generate DEVLOOP_API_TOKEN locally (never printed) and upload via stdin
    Write-Step "Generating and uploading DEVLOOP_API_TOKEN secret (value is never printed)"
    $token = New-RandomApiToken
    $secRes = Invoke-Wrangler -NodeExe $nodeExe -WranglerEntry $wranglerEntry -WorkDir $resolvedRoot -Args @("secret", "put", "DEVLOOP_API_TOKEN", "--config", $resolvedConfig) -StdinText ($token + "`n")
    if ($secRes.ExitCode -ne 0) {
        throw ("wrangler secret put DEVLOOP_API_TOKEN failed (exit $($secRes.ExitCode)):`n" + (Scrub-Output $secRes.Combined $token))
    }
    Write-Ok "DEVLOOP_API_TOKEN uploaded to Cloudflare Worker secret"

    # 8. Deploy the worker
    Write-Step "Deploying $ExpectedWorkerName"
    $depRes = Invoke-Wrangler -NodeExe $nodeExe -WranglerEntry $wranglerEntry -WorkDir $resolvedRoot -Args @("deploy", "--config", $resolvedConfig)
    $depOutSafe = Scrub-Output $depRes.Combined $token
    if ($depRes.ExitCode -ne 0) {
        throw "wrangler deploy failed (exit $($depRes.ExitCode)):`n$depOutSafe"
    }

    $versionId = ""
    $verMatch = [regex]::Match($depOutSafe, 'Current Version ID:\s*([0-9a-fA-F-]{36})')
    if ($verMatch.Success) { $versionId = $verMatch.Groups[1].Value }

    $resolvedUrl = $WorkerUrl.Trim().TrimEnd('/')
    if ([string]::IsNullOrWhiteSpace($resolvedUrl)) {
        $prefRe = 'https://' + [regex]::Escape($ExpectedWorkerName) + '\.[A-Za-z0-9._-]+\.workers\.dev'
        $urlMatch = [regex]::Match($depOutSafe, $prefRe)
        if (-not $urlMatch.Success) {
            $urlMatch = [regex]::Match($depOutSafe, 'https://[A-Za-z0-9._-]+\.workers\.dev')
        }
        if (-not $urlMatch.Success -and $AllowLoopbackUrl) {
            $urlMatch = [regex]::Match($depOutSafe, 'http://(?:127\.0\.0\.1|localhost):\d+')
        }
        if ($urlMatch.Success) {
            $resolvedUrl = $urlMatch.Value.TrimEnd('/')
        }
    }
    if (-not (Test-ValidWorkerUrl -Url $resolvedUrl -AllowLoopback ([bool]$AllowLoopbackUrl))) {
        throw "Could not determine a valid HTTPS Worker URL from wrangler deploy output. Pass -WorkerUrl explicitly.`n$depOutSafe"
    }
    $verSuffix = if ($versionId) { " (Version ID: $versionId)" } else { "" }
    Write-Ok "Deployed: $resolvedUrl$verSuffix"

    # 9. Write DEVLOOP_API_URL and DEVLOOP_API_TOKEN directly into both .env files (silently)
    Write-Step "Writing DEVLOOP_API_URL and DEVLOOP_API_TOKEN into both .env files (secret hidden)"
    foreach ($t in $envTargets) {
        Update-DotEnvSecretSilently -EnvPath $t.Path -ApiUrl $resolvedUrl -ApiToken $token
        if (-not (Test-DotEnvHasKeysSilently $t.Path)) {
            throw "Verification failed after writing $($t.Path)"
        }
        Write-Ok "Updated $($t.Label) .env ($($t.Path))"
    }

    # 10. Live self-test against deployed /code endpoint + CODES_KV
    if (-not $SkipSelfTest) {
        Write-Step "Running live self-test against $resolvedUrl/code"
        $selfTestAlias = "selftest." + (New-RandomHex 4) + "@devloop.store"
        $expectedCode = New-RandomSixDigits
        $nowSec = [int][DateTimeOffset]::UtcNow.ToUnixTimeSeconds()
        $encodedAlias = [System.Uri]::EscapeDataString($selfTestAlias)

        # 10a. Wrong token must return HTTP 401
        $r401 = Invoke-CodeApiRequest -Url "$resolvedUrl/code?to=$encodedAlias" -BearerToken "wrong-token-selftest"
        if ($r401.StatusCode -ne 401) {
            throw "Self-test failed: wrong token returned HTTP $($r401.StatusCode), expected 401"
        }
        Write-Ok "Unauthenticated/wrong token -> HTTP 401"

        # 10b. Valid token on empty alias must return HTTP 404 (not 401 or 503)
        $r404 = Invoke-CodeApiRequest -Url "$resolvedUrl/code?to=$encodedAlias" -BearerToken $token
        if ($r404.StatusCode -ne 404) {
            throw "Self-test failed: empty alias returned HTTP $($r404.StatusCode), expected 404 (body: $(Scrub-Output $r404.Body $token))"
        }
        Write-Ok "Valid token on empty alias -> HTTP 404 (auth + CODES_KV binding verified)"

        # 10c. Put temporary 60s code entry in CODES_KV via temp file (avoids Windows quote escaping issues)
        $kvPayload = '[{"alias":"' + $selfTestAlias + '","sender":"selftest@tiktokmail.com","code":"' + $expectedCode + '","time":' + $nowSec + '}]'
        $selfTestTempFile = Join-Path ([System.IO.Path]::GetTempPath()) ("devloop-selftest-" + (New-RandomHex 4) + ".json")
        $utf8NoBom = New-Object System.Text.UTF8Encoding($false)
        [System.IO.File]::WriteAllText($selfTestTempFile, $kvPayload, $utf8NoBom)

        $putRes = Invoke-Wrangler -NodeExe $nodeExe -WranglerEntry $wranglerEntry -WorkDir $resolvedRoot -Args @(
            "kv", "key", "put", "code:$selfTestAlias",
            "--namespace-id", $kvId,
            "--ttl", "60",
            "--path", $selfTestTempFile,
            "--config", $resolvedConfig
        )
        if ($putRes.ExitCode -ne 0) {
            throw ("Self-test KV put failed (exit $($putRes.ExitCode)):`n" + (Scrub-Output $putRes.Combined $token))
        }
        $selfTestKeyWritten = $true

        # 10d. Poll GET /code (retry briefly for Cloudflare KV propagation)
        $matched = $false
        $lastStatus = 0
        for ($attempt = 1; $attempt -le 6; $attempt++) {
            $since = $nowSec - 5
            $r200 = Invoke-CodeApiRequest -Url "$resolvedUrl/code?to=$encodedAlias&since=$since&sender=tiktok" -BearerToken $token
            $lastStatus = $r200.StatusCode
            if ($r200.StatusCode -eq 200) {
                try {
                    $bodyObj = $r200.Body | ConvertFrom-Json
                    $codeProp = if ($null -ne $bodyObj) { $bodyObj.PSObject.Properties["code"] } else { $null }
                    $aliasProp = if ($null -ne $bodyObj) { $bodyObj.PSObject.Properties["alias"] } else { $null }
                    if ($null -ne $codeProp -and $null -ne $aliasProp -and [string]$codeProp.Value -eq $expectedCode -and [string]$aliasProp.Value -eq $selfTestAlias) {
                        $matched = $true
                        break
                    }
                } catch {
                    # Transient non-JSON edge response during KV propagation; retry cleanly.
                }
            }
            if ($attempt -lt 6) { Start-Sleep -Seconds 2 }
        }
        if (-not $matched) {
            throw "Self-test failed: expected HTTP 200 with code match after KV put (last HTTP $lastStatus)"
        }
        Write-Ok "Authenticated KV round-trip -> HTTP 200 (exact 6-digit code matched)"
    } else {
        Write-Warn "Skipped live self-test (-SkipSelfTest)"
    }

    Write-Step "Done"
    Write-Ok "Worker URL: $resolvedUrl"
    Write-Ok "CODES_KV ID: $kvId"
    if ($versionId) { Write-Ok "Version ID: $versionId" }
    Write-Host "  Rollback if needed: npx wrangler rollback d7b2862c-5aeb-4fea-99fa-0ac6d2b16136"
    Write-Host "  Remember to commit the updated wrangler.jsonc (CODES_KV id is not a secret)."
}
catch {
    $safeErr = Scrub-Output ($_.Exception.Message) $token
    Write-Fail $safeErr
    exit 1
}
finally {
    if (-not [string]::IsNullOrEmpty($selfTestTempFile) -and (Test-Path -LiteralPath $selfTestTempFile)) {
        Remove-Item -LiteralPath $selfTestTempFile -Force -ErrorAction SilentlyContinue
    }
    if ($selfTestKeyWritten -and -not [string]::IsNullOrEmpty($selfTestAlias) -and -not [string]::IsNullOrEmpty($selfTestKvId) -and $null -ne $nodeExe -and $null -ne $wranglerEntry) {
        try {
            $delRes = Invoke-Wrangler -NodeExe $nodeExe -WranglerEntry $wranglerEntry -WorkDir $resolvedRoot -Args @(
                "kv", "key", "delete", "code:$selfTestAlias",
                "--namespace-id", $selfTestKvId,
                "--config", $resolvedConfig
            )
            if ($delRes.ExitCode -eq 0) {
                Write-Ok "Cleaned up temporary self-test key from CODES_KV"
            } else {
                Write-Warn "Temporary self-test key delete returned exit $($delRes.ExitCode) (it expires automatically in 60s)."
            }
        } catch {
            Write-Warn "Could not delete temporary self-test key (it expires automatically in 60s)."
        }
    }
    $token = $null
}
