<#
.SYNOPSIS
    Put the Windows and macOS builds of one AICountly Remote release into one folder, with its
    manifest, ready for the S0 publisher.

.DESCRIPTION
    The Windows build comes from release-local.ps1 on the owner's PC. The macOS build comes from
    the GitHub build-only workflow desktop-macos-dmgs.yml (artifact remote-macos-dmgs). Both must
    be the same commit, version and build, and this refuses otherwise:

      * version, build and commit come from release-local.ps1's evidence folder,
        release-evidence/<version>-b<build>/ (its UNSIGNED-SUMMARY.txt and, when signed,
        SIGNED-SUMMARY.txt);
      * the Windows installer must be the one those summaries hashed. A signed release needs
        a valid Authenticode signature; an unsigned one must be asked for with -Unsigned and
        gets UNSIGNED-windows.txt beside it;
      * the macOS folder's BUILT_FROM.txt must name the same commit, version and build. Its two
        disk images must match SHA256SUMS-macos.txt, and its UNSIGNED-macos.txt is carried over.

    Then it runs make-manifest.mjs --zip-windows, which renames everything to its published name,
    adds the installer's .zip and writes one SHA256SUMS.txt. The result:

      release-evidence/<version>-b<build>/publish/staging/   the files, and nothing else
      release-evidence/<version>-b<build>/publish/manifest.json

    It reads files only: no network, no Dev Lab, no GitHub. It prints the commands that follow.

.EXAMPLE
    pwsh -File desktop/scripts/stage-release.ps1 -Evidence release-evidence/2.3.0-b202612180412 `
        -WindowsInstaller "desktop/target/x86_64-pc-windows-msvc/release/bundle/nsis/AICountly Remote_2.3.0_x64-setup.exe" `
        -MacFolder $HOME/Downloads/remote-macos-dmgs -Channel beta -Unsigned
#>
[CmdletBinding()]
param(
    [Parameter(Mandatory = $true)] [string] $Evidence,
    [Parameter(Mandatory = $true)] [string] $WindowsInstaller,
    [Parameter(Mandatory = $true)] [string] $MacFolder,
    [Parameter(Mandatory = $true)] [ValidateSet('beta', 'production')] [string] $Channel,
    # The Windows installer is not code-signed, deliberately (as 2.2.1 was).
    [switch] $Unsigned,
    # Builds older than this must update before they are used again (make-manifest.mjs --minimum-build).
    [ValidatePattern('^(\d{12})?$')] [string] $MinimumBuild = ''
)

$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest

function Get-Sha256([string] $Path) { (Get-FileHash -LiteralPath $Path -Algorithm SHA256).Hash.ToLowerInvariant() }

$desktop = (Resolve-Path (Join-Path $PSScriptRoot '..')).Path
$Evidence = (Resolve-Path $Evidence).Path
$WindowsInstaller = (Resolve-Path -LiteralPath $WindowsInstaller).Path
$MacFolder = (Resolve-Path -LiteralPath $MacFolder).Path

# ------------------------------------------------------------ the release
$leaf = Split-Path $Evidence -Leaf
if ($leaf -notmatch '^(\d+\.\d+\.\d+)-b(\d{12})$') { throw "$Evidence is not a release-local.ps1 evidence folder (<version>-b<build>)." }
$version, $build = $Matches[1], $Matches[2]

$unsignedSummary = Join-Path $Evidence 'UNSIGNED-SUMMARY.txt'
if (-not (Test-Path $unsignedSummary)) { throw "No UNSIGNED-SUMMARY.txt in ${Evidence}: run release-local.ps1 -Phase unsigned first." }
$summary = Get-Content $unsignedSummary
$commitLine = $summary | Where-Object { $_ -match '^commit\s+([0-9a-f]{40})\s*$' } | Select-Object -First 1
if (-not $commitLine) { throw "$unsignedSummary names no commit." }
$commit = ([regex]::Match($commitLine, '[0-9a-f]{40}')).Value
if (($summary | Select-Object -First 1) -notmatch [regex]::Escape("AICountly Remote $version build $build")) {
    throw "$unsignedSummary is not for $version build $build."
}
Write-Host "Release $version build $build ($Channel), commit $commit"

# ------------------------------------------------------------ Windows
$installerName = Split-Path $WindowsInstaller -Leaf
if ($installerName -notlike "*_$($version)_x64-setup.exe") { throw "$installerName is not the $version x64 installer." }
$winHash = Get-Sha256 $WindowsInstaller
$signature = Get-AuthenticodeSignature -LiteralPath $WindowsInstaller
if ($Unsigned) {
    if ($signature.Status -ne 'NotSigned') { throw "-Unsigned, but $installerName carries a signature ($($signature.Status)). Leave out -Unsigned for a signed release." }
    if (-not ($summary | Where-Object { $_ -eq "$winHash  $installerName" })) {
        throw "$installerName is not the unsigned installer UNSIGNED-SUMMARY.txt recorded ($winHash)."
    }
}
else {
    if ($signature.Status -ne 'Valid') { throw "$installerName is not validly signed ($($signature.Status)). Sign it with release-local.ps1 -Phase signed, or pass -Unsigned deliberately." }
    $signedSummary = Join-Path $Evidence 'SIGNED-SUMMARY.txt'
    if (-not (Test-Path $signedSummary)) { throw "No SIGNED-SUMMARY.txt in $Evidence." }
    $signedLines = Get-Content $signedSummary
    if (-not ($signedLines | Where-Object { $_ -match "^commit\s+$commit\s*$" })) { throw "SIGNED-SUMMARY.txt is not for commit $commit." }
    if (-not ($signedLines | Where-Object { $_ -eq "$winHash  $installerName" })) { throw "$installerName is not the signed installer SIGNED-SUMMARY.txt recorded." }
}
Write-Host "  Windows x64: $installerName, $(if ($Unsigned) { 'UNSIGNED' } else { "signed by $($signature.SignerCertificate.Subject)" })"

# ------------------------------------------------------------ macOS
$builtFrom = Join-Path $MacFolder 'BUILT_FROM.txt'
if (-not (Test-Path $builtFrom)) { throw "No BUILT_FROM.txt in ${MacFolder}: is this the remote-macos-dmgs artifact of desktop-macos-dmgs.yml?" }
$from = @{}
foreach ($line in Get-Content $builtFrom) { if ($line -match '^(\w+) (\S+)$') { $from[$Matches[1]] = $Matches[2] } }
foreach ($pair in @(@('commit', $commit), @('version', $version), @('build', $build))) {
    if ($from[$pair[0]] -cne $pair[1]) { throw "The macOS build is $($pair[0]) '$($from[$pair[0]])', the Windows build '$($pair[1])'. Build macOS from the same commit." }
}
$dmgs = @('arm64', 'x64' | ForEach-Object { "Aicountly-Remote-$version-b$build-$_.dmg" })
$present = @(Get-ChildItem -LiteralPath $MacFolder -File | ForEach-Object Name)
$unexpected = @($present | Where-Object { $_ -notin ($dmgs + 'SHA256SUMS-macos.txt', 'UNSIGNED-macos.txt', 'BUILT_FROM.txt') })
if ($unexpected.Count) { throw "Unexpected files in $($MacFolder): $($unexpected -join ', ')" }
foreach ($name in $dmgs + 'SHA256SUMS-macos.txt', 'UNSIGNED-macos.txt') {
    if ($name -notin $present) { throw "$name is missing from $MacFolder." }
}
$sums = @{}
foreach ($line in Get-Content (Join-Path $MacFolder 'SHA256SUMS-macos.txt')) {
    if ($line -match '^([0-9a-f]{64}) [ *](.+)$') { $sums[$Matches[2]] = $Matches[1] }
}
foreach ($dmg in $dmgs) {
    if ($sums[$dmg] -cne (Get-Sha256 (Join-Path $MacFolder $dmg))) { throw "$dmg does not match SHA256SUMS-macos.txt." }
}
Write-Host "  macOS arm64 and x64: disk images match SHA256SUMS-macos.txt (ad-hoc signed, UNSIGNED-macos.txt)"

# ------------------------------------------------------------ staging
$publish = Join-Path $Evidence 'publish'
$staging = Join-Path $publish 'staging'
if (Test-Path $publish) { throw "$publish already exists. Move it aside to stage again." }
New-Item -ItemType Directory -Force -Path $staging | Out-Null

# The build goes into the installer's name here; make-manifest.mjs reads it back out.
$winName = "Aicountly-Remote-$version-b$build-x64-Setup.exe"
Copy-Item -LiteralPath $WindowsInstaller -Destination (Join-Path $staging $winName)
"$winHash  $winName" | Set-Content -LiteralPath (Join-Path $staging 'SHA256SUMS.txt') -Encoding ascii
if ($Unsigned) {
    "Unsigned $Channel build $version b$build from commit $commit." |
        Set-Content -LiteralPath (Join-Path $staging 'UNSIGNED-windows.txt') -Encoding ascii
}
foreach ($name in $dmgs + 'SHA256SUMS-macos.txt', 'UNSIGNED-macos.txt') {
    Copy-Item -LiteralPath (Join-Path $MacFolder $name) -Destination (Join-Path $staging $name)
}

$manifest = Join-Path $publish 'manifest.json'
$arguments = @((Join-Path $desktop 'scripts/make-manifest.mjs'), '--dir', $staging, '--product', 'remote', '--version', $version,
    '--channel', $Channel, '--out', $manifest, '--zip-windows')
if ($MinimumBuild) { $arguments += @('--minimum-build', $MinimumBuild) }
& node @arguments | Out-Null
if ($LASTEXITCODE -ne 0) { throw 'make-manifest.mjs refused this release. See the lines above.' }

$doc = Get-Content -Raw $manifest | ConvertFrom-Json
$kinds = @($doc.files | ForEach-Object { "$($_.platform)/$($_.arch)/$($_.kind)" })
foreach ($want in 'windows/x64/installer', 'windows/x64/zipped-installer', 'macos/arm64/disk-image', 'macos/x64/disk-image') {
    if ($want -notin $kinds) { throw "The manifest has no $want." }
}
$digest = Get-Sha256 $manifest
Write-Host ''
Write-Host "Staged in $publish" -ForegroundColor Green
$doc.files | ForEach-Object { Write-Host ("  {0,-8} {1,-6} {2,-17} signed={3,-5} {4}" -f $_.platform, $_.arch, $_.kind, $_.signed, $_.file) }
Write-Host "  manifest sha256 $digest"
Write-Host ''
Write-Host 'Next (owner): copy to S0, stage there, then post the command it prints on Dev Lab (8 PM to 8 AM IST):'
Write-Host "  scp -r `"$publish`" aicountly-s0:remote-$version-b$build"
Write-Host "  ssh -t aicountly-s0 'sudo /usr/bin/python3 -I /opt/aicountly-beta-releases/remote-downloads-v1/publish.py stage remote-$version-b$build/staging remote-$version-b$build/manifest.json'"
Write-Host "  /publish downloads $version b$build $digest"
