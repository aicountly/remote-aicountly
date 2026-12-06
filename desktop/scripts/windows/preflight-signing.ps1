<#
.SYNOPSIS
    Read-only checks before a signed AICOUNTLY Remote release (SSL.com eSigner,
    OV code signing, on the owner's Windows PC).

.DESCRIPTION
    Checks what a machine can check and prints what only a person can. Changes
    nothing, signs nothing, asks for no credential. release-local.ps1 runs it
    at the start of both phases; run it by hand any time:

        pwsh -File desktop/scripts/windows/preflight-signing.ps1 -Commit <sha> [-Phase signed]

    The full checklist, with the reasons, is docs/desktop/SIGNING_CHECKLIST.md.
#>
[CmdletBinding()]
param(
    [ValidatePattern('^[0-9a-f]{40}$')]
    [string] $Commit,
    [ValidateSet('unsigned', 'signed')]
    [string] $Phase = 'unsigned',
    [string] $Thumbprint = 'C3A39393FC2E3854EF0300679D2540266E0852D9',
    [string] $CodeSignTool = 'C:\Tools\CodeSignTool'
)

$ErrorActionPreference = 'Continue'
$repoRoot = (Resolve-Path (Join-Path $PSScriptRoot '..\..\..')).Path
$desktopRoot = Join-Path $repoRoot 'desktop'
$script:failed = 0
$script:warned = 0

function Report([string] $Level, [string] $Text) {
    switch ($Level) {
        'OK'   { Write-Host "  OK    $Text" -ForegroundColor Green }
        'WARN' { $script:warned++; Write-Host "  WARN  $Text" -ForegroundColor Yellow }
        'FAIL' { $script:failed++; Write-Host "  FAIL  $Text" -ForegroundColor Red }
        'ASK'  { Write-Host "  [ ]   $Text" -ForegroundColor Cyan }
    }
}

Write-Host "Signing preflight ($Phase phase)" -ForegroundColor Cyan

# ----------------------------------------------------------------- source
if ($Commit) {
    $head = (git -C $repoRoot rev-parse HEAD).Trim()
    if ($head -eq $Commit) { Report OK "checkout is exactly $Commit" }
    else { Report FAIL "checkout is $head, not $Commit" }

    # Tauri rewrites src-tauri/Cargo.toml with LF line endings; that is not a change.
    $changed = @(git -C $repoRoot diff --ignore-cr-at-eol --name-only HEAD)
    $untracked = @(git -C $repoRoot ls-files --others --exclude-standard)
    if ($changed.Count + $untracked.Count -eq 0) { Report OK 'no local changes' }
    else { Report FAIL "local changes: $(($changed + $untracked) -join ', ')" }
}
else {
    Report WARN 'no -Commit given: the source was not checked'
}

$cargoConfig = Join-Path $desktopRoot '.cargo/config.toml'
if ((Test-Path $cargoConfig) -and (Select-String -Path $cargoConfig -Pattern '/Brepro' -Quiet)) {
    Report OK 'reproducible links (/Brepro) configured'
}
else {
    Report FAIL 'desktop/.cargo/config.toml does not link with /Brepro: approved hashes will not survive a relink'
}

# ------------------------------------------------------------------ tools
foreach ($tool in 'git', 'node', 'npm', 'cargo', 'pwsh') {
    if (Get-Command $tool -ErrorAction SilentlyContinue) { Report OK "$tool found" }
    else { Report FAIL "$tool is not on PATH" }
}
if (Get-Command cargo-audit -ErrorAction SilentlyContinue) { Report OK 'cargo-audit found' }
else { Report FAIL 'cargo-audit is not on PATH (is %USERPROFILE%\.cargo\bin on PATH?)' }

$signtool = Get-ChildItem 'C:\Program Files (x86)\Windows Kits\10\bin' -Recurse -Filter signtool.exe -ErrorAction SilentlyContinue |
    Where-Object { $_.FullName -match '\\x64\\' } | Select-Object -First 1
if ($signtool) { Report OK "signtool: $($signtool.FullName)" } else { Report FAIL 'signtool.exe (Windows SDK) not found' }

# ---------------------------------------------------------- signing setup
$certificate = Get-ChildItem Cert:\CurrentUser\My -ErrorAction SilentlyContinue |
    Where-Object { $_.Thumbprint -eq $Thumbprint } | Select-Object -First 1
if (-not $certificate) {
    Report FAIL "certificate ${Thumbprint} is not in CurrentUser\My (open eSigner CKA, sign in, Current User store)"
}
elseif ($certificate.Subject -eq $certificate.Issuer) {
    Report FAIL 'the certificate is self-signed'
}
else {
    $days = [int]($certificate.NotAfter - (Get-Date)).TotalDays
    if ($days -lt 0) { Report FAIL "certificate expired on $($certificate.NotAfter.ToString('yyyy-MM-dd'))" }
    elseif ($days -lt 30) { Report WARN "certificate expires in $days days ($($certificate.NotAfter.ToString('yyyy-MM-dd'))): plan the renewal" }
    else { Report OK "certificate $($certificate.Subject.Split(',')[0]) valid to $($certificate.NotAfter.ToString('yyyy-MM-dd'))" }
}

$ksp = Join-Path $env:WINDIR 'System32\eSignerKSP.dll'
if (Test-Path $ksp) { Report OK 'eSigner key storage provider installed' } else { Report FAIL "eSigner KSP not found at ${ksp}: reinstall eSigner CKA" }

if (Get-Process -Name 'eSigner CKA' -ErrorAction SilentlyContinue) { Report OK 'eSigner CKA is running' }
elseif ($Phase -eq 'signed') { Report FAIL 'eSigner CKA is not running: start it from the Start menu and sign in' }
else { Report WARN 'eSigner CKA is not running (needed for the signed phase)' }

$jar = Get-ChildItem (Join-Path $CodeSignTool 'jar') -Filter 'code_sign_tool*.jar' -ErrorAction SilentlyContinue | Select-Object -First 1
$java = Get-ChildItem $CodeSignTool -Recurse -Filter java.exe -ErrorAction SilentlyContinue | Select-Object -First 1
if ($jar -and $java) { Report OK "CodeSignTool: $($jar.Name)" } else { Report FAIL "CodeSignTool (jar + bundled Java) not found under $CodeSignTool" }

# Tokens a previous run should have deleted.
$leftover = @(Get-ChildItem (Join-Path $env:APPDATA 'eSignerCKA\KSP') -Filter *.log -ErrorAction SilentlyContinue) +
    @(Get-ChildItem (Join-Path $CodeSignTool 'logs') -File -ErrorAction SilentlyContinue)
if ($leftover.Count -eq 0) { Report OK 'no CKA / CodeSignTool logs left from earlier runs' }
else { Report WARN "$($leftover.Count) CKA/CodeSignTool log file(s) exist; they can hold OAuth tokens. release-local deletes them after signing." }

# ------------------------------------------------------- only a person can
Write-Host ''
Write-Host 'Confirm by hand:' -ForegroundColor Cyan
Report ASK 'the release commit was reviewed and is the head of its Dev Lab PR'
Report ASK 'eSigner CKA shows you SIGNED IN, Manual mode (a stale sign-in fails with "authorization grant is invalid")'
Report ASK 'your authenticator is at hand: one one-time code per signed file (9 for Remote)'
Report ASK 'about 20 quiet minutes: do not let the PC sleep while CKA windows are open'
if ($Phase -eq 'signed') {
    Report ASK 'the unsigned hashes of THIS build were approved, and the unsigned files scanned clean with K7'
}

Write-Host ''
if ($script:failed -gt 0) {
    Write-Host "$($script:failed) check(s) failed, $($script:warned) warning(s). Fix the failures before signing." -ForegroundColor Red
    exit 1
}
Write-Host "Preflight passed with $($script:warned) warning(s)." -ForegroundColor Green
exit 0
