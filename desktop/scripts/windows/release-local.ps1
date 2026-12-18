<#
.SYNOPSIS
    Build and sign an AICountly Remote release on the owner's Windows PC, in two
    reviewed phases.

.DESCRIPTION
    The release is made on a Windows machine the owner sits at, not in CI,
    because the signing credential stays with the owner: SSL.com eSigner, an OV
    code signing certificate, eSigner CKA in Manual mode (a fresh one-time code
    for every signature) and SSL.com's enforced pre-signing malware scan.

    Phase `unsigned`
      1. Refuses to run unless the checkout is exactly -Commit, with no local
         changes, so the build is the reviewed source.
      2. Dependency checks: `cargo audit` and `npm audit --audit-level=high`.
         A finding stops the release.
      3. Builds with the bundler's signCommand pointed at sign.ps1 in `record`
         mode: the build is configured exactly as the signed one will be, and
         every file the bundler would sign is hashed instead of signed.
      4. Writes release-evidence/<build>/ with the recorded hashes and the
         unsigned installer's hash, for the reviewer to approve.

    Phase `signed`
      1. The same source checks, plus the approval: -ApprovedBy must name the
         reviewer of the hashes from the unsigned phase.
      2. Asks for the SSL.com account password in a masked prompt. It lives
         only in this process's environment, for this run.
      3. Builds again with real signing. sign.ps1 refuses any file whose hash
         differs from the approved one, scans each file with eSigner, then signs
         it through CKA, which asks the owner for a one-time code each time.
      4. Verifies the installer, the application and the service with
         verify.ps1, and writes the signed hashes and signer details to the
         evidence folder.
      5. Always, success or failure: removes the password from the
         environment and deletes the CKA and CodeSignTool logs, which hold
         OAuth tokens.

    Before either phase, read the published versions from Dev Lab, in a
    PowerShell 7 window signed in with devlab login. The release gate refuses
    without them, or when they are more than six hours old:

        & ./desktop/scripts/devlab-published.ps1

.PARAMETER Phase
    `unsigned` or `signed`.

.PARAMETER Commit
    The full 40-character commit the release is built from: the reviewed and
    pinned SHA. The checkout must be exactly this commit.

.PARAMETER ApprovedBy
    Signed phase only: who approved the unsigned hashes.

.PARAMETER CodeSignTool
    Folder of SSL.com CodeSignTool for Windows (it contains jar\ and its own
    Java runtime). Defaults to C:\Tools\CodeSignTool.

.PARAMETER Thumbprint
    The code signing certificate loaded by eSigner CKA into CurrentUser\My.

.PARAMETER CredentialId
    The eSigner credential ID of that certificate.

.PARAMETER Username
    The SSL.com account that runs the malware scan.

.EXAMPLE
    pwsh -File desktop/scripts/windows/release-local.ps1 -Phase unsigned -Commit <sha>

.EXAMPLE
    pwsh -File desktop/scripts/windows/release-local.ps1 -Phase signed -Commit <sha> -ApprovedBy "reviewer name"
#>

[CmdletBinding()]
param(
    [Parameter(Mandatory = $true)]
    [ValidateSet('unsigned', 'signed')]
    [string] $Phase,

    [Parameter(Mandatory = $true)]
    [ValidatePattern('^[0-9a-f]{40}$')]
    [string] $Commit,

    [string] $ApprovedBy,

    [string] $CodeSignTool = 'C:\Tools\CodeSignTool',

    [string] $Thumbprint = 'C3A39393FC2E3854EF0300679D2540266E0852D9',

    [string] $CredentialId = 'c09d624b-4a68-455d-95e6-b25fdd1a395f',

    [string] $Username,

    [ValidateSet('x86_64-pc-windows-msvc', 'aarch64-pc-windows-msvc')]
    [string] $Target = 'x86_64-pc-windows-msvc'
)

$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest

$desktopRoot = (Resolve-Path (Join-Path $PSScriptRoot '..' '..')).Path
$repoRoot = (Resolve-Path (Join-Path $desktopRoot '..')).Path
$release = Join-Path $desktopRoot "target/$Target/release"
# Tauri names the NSIS installer after the target's architecture.
$installerArch = @{ 'x86_64-pc-windows-msvc' = 'x64'; 'aarch64-pc-windows-msvc' = 'arm64' }[$Target]

function Find-Installer {
    $pattern = Join-Path $release "bundle/nsis/*_$($version)_$($installerArch)-setup.exe"
    $found = Get-ChildItem $pattern -ErrorAction SilentlyContinue | Select-Object -First 1
    if (-not $found) { throw "No installer matching $pattern. Did the $Target build produce one?" }
    $found
}

function Write-Step { param([string] $Text) Write-Host ''; Write-Host "== $Text" -ForegroundColor Cyan }

# ------------------------------------------------------------------ source
Write-Step "Checking the source is exactly $Commit"

$head = (git -C $repoRoot rev-parse HEAD).Trim()
if ($head -ne $Commit) { throw "The checkout is at $head, not the reviewed commit $Commit." }

# Content changes to tracked files, ignoring line endings only: the Tauri CLI
# rewrites src-tauri/Cargo.toml with LF endings on every build, which a
# core.autocrlf checkout reports as modified although nothing changed. Plus any
# untracked file that is not ignored.
$changed = @(git -C $repoRoot diff --ignore-cr-at-eol --name-only HEAD)
$untracked = @(git -C $repoRoot ls-files --others --exclude-standard)
$dirty = @($changed + $untracked | Where-Object { $_ })
if ($dirty.Count -gt 0) { throw "The checkout has local changes; a release is built only from the reviewed commit:`n$($dirty -join "`n")" }

# The build number: the commit's own time, UTC, to the minute. The macOS build
# (.github/workflows/desktop-macos-dmgs.yml) computes it the same way, so both
# platforms of one commit share it.
$seconds = [long](git -C $repoRoot show -s --format=%ct HEAD)
$build = [DateTimeOffset]::FromUnixTimeSeconds($seconds).UtcDateTime.ToString('yyyyMMddHHmm', [Globalization.CultureInfo]::InvariantCulture)
$env:AICOUNTLY_REMOTE_BUILD = $build

$cargoToml = Get-Content (Join-Path $desktopRoot 'Cargo.toml') -Raw
if ($cargoToml -notmatch '(?m)^version\s*=\s*"([^"]+)"') { throw 'The workspace version could not be read.' }
$version = $Matches[1]

$evidence = Join-Path $repoRoot "release-evidence/$version-b$build"
New-Item -ItemType Directory -Force -Path $evidence | Out-Null
$recorded = Join-Path $evidence 'unsigned-sign-candidates.sha256'
$approved = Join-Path $evidence 'approved.sha256'

Write-Host "  version $version, build $build, commit $Commit"
Write-Host "  evidence: $evidence"

# ---------------------------------------------------------- release gate
# No release without a version higher than every published one and its notes in
# desktop/RELEASES.md. The published versions come from Dev Lab, read beforehand
# in a signed-in window: & ./desktop/scripts/devlab-published.ps1
Write-Step 'Release gate (version higher than every published one, release notes)'
$published = Join-Path $repoRoot 'release-evidence/published-from-devlab.json'
& node (Join-Path $desktopRoot 'scripts/release-gate.mjs') --version $version --build $build --published $published
if ($LASTEXITCODE -ne 0) { throw 'The release gate refused this release. See the lines above.' }

# ------------------------------------------------------------- preflight
# The machine-checkable half of docs/desktop/SIGNING_CHECKLIST.md.
Write-Step 'Signing preflight'
& pwsh -NoProfile -File (Join-Path $PSScriptRoot 'preflight-signing.ps1') -Commit $Commit -Phase $Phase `
    -Thumbprint $Thumbprint -CodeSignTool $CodeSignTool
if ($LASTEXITCODE -ne 0) { throw 'The signing preflight failed. See docs/desktop/SIGNING_CHECKLIST.md.' }

# ---------------------------------------------------------- dependencies
Write-Step 'Dependency checks'

Push-Location $desktopRoot
try {
    if (-not (Get-Command cargo-audit -ErrorAction SilentlyContinue)) {
        throw 'cargo-audit is not installed. Install it with: cargo install cargo-audit --locked'
    }
    # The RustSec database is fetched with the system git, not cargo-audit's
    # built-in client: on the release PC the built-in one fails the TLS
    # handshake to GitHub (the antivirus's web filtering), while git works.
    # Same strictness as CI: --deny warnings.
    $advisoryDb = Join-Path $env:LOCALAPPDATA 'aicountly\advisory-db'
    if (Test-Path (Join-Path $advisoryDb '.git')) {
        & git -C $advisoryDb pull --ff-only --quiet
    }
    else {
        & git clone --quiet --depth 1 https://github.com/RustSec/advisory-db.git $advisoryDb
    }
    if ($LASTEXITCODE -ne 0) { throw 'The RustSec advisory database could not be updated. The release stops here.' }

    & cargo audit --db $advisoryDb --no-fetch --deny warnings
    if ($LASTEXITCODE -ne 0) { throw 'cargo audit reported a problem. The release stops here.' }

    & npm audit --audit-level=high
    if ($LASTEXITCODE -ne 0) { throw 'npm audit reported a high or critical issue. The release stops here.' }
}
finally {
    Pop-Location
}

# ------------------------------------------------------------- unsigned
if ($Phase -eq 'unsigned') {
    Write-Step 'Unsigned build (files the bundler would sign are hashed, not signed)'

    Remove-Item $recorded -Force -ErrorAction SilentlyContinue
    $env:AICOUNTLY_SIGN_METHOD = 'record'
    $env:AICOUNTLY_SIGN_RECORD = $recorded

    try {
        & pwsh -NoProfile -File (Join-Path $PSScriptRoot 'build.ps1') -Configuration release -Target $Target -Sign
        if ($LASTEXITCODE -ne 0) { throw 'The unsigned build failed.' }
    }
    finally {
        Remove-Item Env:AICOUNTLY_SIGN_METHOD, Env:AICOUNTLY_SIGN_RECORD -ErrorAction SilentlyContinue
    }

    # What the reviewer approves: every file signed BEFORE it is packaged. The
    # uninstaller and the installer are left out, because in the signed build
    # they contain signed files and so cannot have these hashes. makensis hands
    # the uninstaller over under a random temporary name (nsXXXX.tmp).
    Get-Content $recorded |
        Where-Object { $_ -notmatch '\s(uninstall\.exe|.*-setup\.exe|ns[A-Za-z0-9]+\.tmp)$' } |
        Sort-Object -Unique |
        Set-Content -Path $approved -Encoding utf8

    $installer = Find-Installer
    $summary = @(
        "AICountly Remote $version build $build -- UNSIGNED candidate"
        "commit   $Commit"
        "built    $(Get-Date -Format o) on $env:COMPUTERNAME"
        ''
        'Files that will be signed (approve these hashes):'
        (Get-Content $approved)
        ''
        'Unsigned installer (for reference; the signed one will differ):'
        "$((Get-FileHash $installer.FullName -Algorithm SHA256).Hash.ToLowerInvariant())  $($installer.Name)"
    )
    $summary | Set-Content -Path (Join-Path $evidence 'UNSIGNED-SUMMARY.txt') -Encoding utf8
    $summary | ForEach-Object { Write-Host $_ }

    Write-Host ''
    Write-Host 'Next: have the hashes above approved and scan the unsigned files with your antivirus:' -ForegroundColor Yellow
    Write-Host "  $release" -ForegroundColor Yellow
    Write-Host "Then: release-local.ps1 -Phase signed -Commit $Commit -ApprovedBy '<reviewer>'" -ForegroundColor Yellow
    exit 0
}

# --------------------------------------------------------------- signed
if (-not $ApprovedBy) { throw 'The signed phase needs -ApprovedBy: who approved the unsigned hashes.' }
if (-not $Username) { throw 'The signed phase needs -Username: the SSL.com account that runs the malware scan.' }
if (-not (Test-Path $approved)) { throw "No approved hashes for build $build at $approved. Run the unsigned phase first." }

$certificate = Get-ChildItem Cert:\CurrentUser\My | Where-Object { $_.Thumbprint -eq $Thumbprint } | Select-Object -First 1
if (-not $certificate) { throw "Certificate $Thumbprint is not in CurrentUser\My. Sign in to eSigner CKA and load it." }
if (-not (Test-Path (Join-Path $CodeSignTool 'jar'))) { throw "CodeSignTool was not found at $CodeSignTool." }

Write-Step 'Signed build'
Write-Host "  approved by: $ApprovedBy"
Write-Host "  signer:      $($certificate.Subject)"
Write-Host ''

$secure = Read-Host -AsSecureString "SSL.com password for '$Username' (used for the malware scan; not stored)"
$env:AICOUNTLY_ESIGNER_PASSWORD = [System.Net.NetworkCredential]::new('', $secure).Password
$secure.Dispose()

$env:AICOUNTLY_SIGN_METHOD = 'certificate'
$env:AICOUNTLY_SIGN_THUMBPRINT = $Thumbprint
$env:AICOUNTLY_SIGN_TIMESTAMP_URL = 'http://ts.ssl.com'
$env:AICOUNTLY_SIGN_APPROVED = $approved
$env:AICOUNTLY_SIGN_SCAN = 'esigner'
$env:AICOUNTLY_ESIGNER_TOOL = $CodeSignTool
$env:AICOUNTLY_ESIGNER_USERNAME = $Username
$env:AICOUNTLY_ESIGNER_CREDENTIAL_ID = $CredentialId

# sign.ps1 keeps a copy of every file as it was signed: the build folder holds
# an unsigned app afterwards (Tauri restores it after packaging the signed,
# patched copy) and the uninstaller only ever exists as a temporary file.
$signedFiles = Join-Path $evidence 'signed-files'
Remove-Item $signedFiles -Recurse -Force -ErrorAction SilentlyContinue
$env:AICOUNTLY_SIGN_KEEP = $signedFiles

Write-Host 'eSigner CKA will ask for a one-time code for every file it signs (9 for Remote).' -ForegroundColor Yellow

$signedOk = $false
try {
    & pwsh -NoProfile -File (Join-Path $PSScriptRoot 'build.ps1') -Configuration release -Target $Target -Sign
    if ($LASTEXITCODE -ne 0) { throw 'The signed build failed.' }
    $signedOk = $true
}
finally {
    foreach ($name in 'AICOUNTLY_ESIGNER_PASSWORD', 'AICOUNTLY_ESIGNER_USERNAME', 'AICOUNTLY_ESIGNER_CREDENTIAL_ID',
        'AICOUNTLY_ESIGNER_TOOL', 'AICOUNTLY_SIGN_SCAN', 'AICOUNTLY_SIGN_APPROVED', 'AICOUNTLY_SIGN_METHOD',
        'AICOUNTLY_SIGN_THUMBPRINT', 'AICOUNTLY_SIGN_TIMESTAMP_URL', 'AICOUNTLY_SIGN_KEEP') {
        Remove-Item "Env:$name" -ErrorAction SilentlyContinue
    }

    # CKA (and CodeSignTool) write OAuth tokens to their logs.
    $cka = Join-Path $env:APPDATA 'eSignerCKA'
    Get-ChildItem (Join-Path $cka 'KSP') -Filter *.log -ErrorAction SilentlyContinue | Remove-Item -Force -ErrorAction SilentlyContinue
    Clear-Content (Join-Path $cka 'esigner.log') -ErrorAction SilentlyContinue
    Get-ChildItem (Join-Path $CodeSignTool 'logs') -File -ErrorAction SilentlyContinue | Remove-Item -Force -ErrorAction SilentlyContinue
    Write-Host 'Credentials removed from the environment; CKA and CodeSignTool logs deleted.'
}

Write-Step 'Verifying signatures'

# NSIS ignores a failing !uninstfinalize, so a build can finish around a file
# that was never signed. The signing log is the record of every attempt.
$signLog = Join-Path $release 'signing.log'
$failures = @(Select-String -Path $signLog -Pattern '^FAILED' -ErrorAction SilentlyContinue)
if ($failures.Count -gt 0) {
    $failures | ForEach-Object { Write-Host "  $($_.Line)" -ForegroundColor Red }
    throw 'At least one file was not signed (see the signing log above). Nothing here is fit to publish.'
}

$installer = Find-Installer
$checked = @(Get-ChildItem $signedFiles -File | Sort-Object Name | ForEach-Object { $_.FullName })
foreach ($required in @('AicountlyRemote.exe', "AicountlyRemoteService-$Target.exe", 'uninstall.exe', $installer.Name)) {
    if (-not (Test-Path (Join-Path $signedFiles $required))) {
        throw "No signed copy of $required was kept. Nothing here is fit to publish."
    }
}
$shipped = (Get-FileHash $installer.FullName -Algorithm SHA256).Hash
if ($shipped -ne (Get-FileHash (Join-Path $signedFiles $installer.Name) -Algorithm SHA256).Hash) {
    throw 'The installer in the bundle folder is not the one that was signed.'
}

& (Join-Path $PSScriptRoot 'verify.ps1') -Path $checked
if ($LASTEXITCODE -ne 0) { throw 'Verification failed: these files are not fit to publish.' }

$lines = foreach ($path in $checked) {
    $sig = Get-AuthenticodeSignature $path
    $hash = (Get-FileHash $path -Algorithm SHA256).Hash.ToLowerInvariant()
    "$hash  $(Split-Path $path -Leaf)"
    "    status $($sig.Status); signer $($sig.SignerCertificate.Thumbprint); timestamp $($sig.TimeStamperCertificate.Subject)"
}
@(
    "AICountly Remote $version build $build -- SIGNED"
    "commit       $Commit"
    "approved by  $ApprovedBy"
    "signed       $(Get-Date -Format o) on $env:COMPUTERNAME"
    "certificate  $($certificate.Subject) ($Thumbprint)"
    ''
    $lines
) | Set-Content -Path (Join-Path $evidence 'SIGNED-SUMMARY.txt') -Encoding utf8

Get-Content (Join-Path $evidence 'SIGNED-SUMMARY.txt') | ForEach-Object { Write-Host $_ }
Write-Host ''
Write-Host "Signed installer: $($installer.FullName)" -ForegroundColor Green
