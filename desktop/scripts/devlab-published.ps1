<#
.SYNOPSIS
    Read which AICountly Remote versions are published, from the AICOUNTLY Dev Lab, for the release gate.

.DESCRIPTION
    The S0 downloads publisher (scripts/ops/s0/remote-downloads-v1) replies on Dev Lab to every build it
    publishes, as the account lab-migration:

        Remote 2.2.1 (build 202612161155, beta) is published on downloads.aicountly.com.

    This collects those replies from aicountly/remote-aicountly and writes them to a file that
    desktop/scripts/release-gate.mjs reads (release-local.ps1 runs it). It reads only; it posts nothing.

    Run it with & (not pwsh -File) in a PowerShell 7 window signed in to Dev Lab, owner or agent:

        devlab login
        & ./desktop/scripts/devlab-published.ps1

    The file is good for six hours; read it again before a later build.

    Only replies from 16 Dec 2026 on are read: Remote 2.2.0 was the first build the S0 publisher
    published, and everything before it was published through GitHub at lower versions.

.PARAMETER Out
    Where to write the record. Defaults to release-evidence/published-from-devlab.json at the
    repository root (release-evidence/ is ignored by git).
#>
[CmdletBinding()]
param(
    [string] $Out
)

$ErrorActionPreference = 'Stop'

$repo = 'aicountly/remote-aicountly'
$publisher = 'lab-migration'
$since = '2026-12-16T00:00:00Z'
$receipt = '^Remote (\d+\.\d+\.\d+) \(build (\d{12}), (beta|production)\) is published on downloads\.aicountly\.com\.'

if (-not $Out) {
    $root = (Resolve-Path (Join-Path $PSScriptRoot '..' '..')).Path
    $Out = Join-Path $root 'release-evidence/published-from-devlab.json'
}

if (-not (Get-Command Invoke-DevLabApi -ErrorAction SilentlyContinue) -or -not (Get-Command devlab -ErrorAction SilentlyContinue)) {
    throw 'The Dev Lab client is not loaded here. Run this in a PowerShell 7 window that has devlab, signed in (devlab login), with & rather than pwsh -File.'
}
# Signs in again by itself if the session expired; refuses in a window that never signed in.
$session = devlab status
if (-not $session.Login) { throw 'Not signed in to Dev Lab. Run devlab login in this window first.' }

$releases = [System.Collections.Generic.List[object]]::new()
$page = 1
while ($true) {
    if ($page -gt 400) { throw 'More than 20,000 comments since 16 Dec 2026: stopping rather than reading a partial list.' }
    # The client accepts only plain path characters, so the time's colons go percent-encoded.
    $rows = @(Invoke-DevLabApi GET "/repos/$repo/issues/comments?since=$([uri]::EscapeDataString($since))&limit=50&page=$page" |
        ForEach-Object { $_ } | Where-Object { $null -ne $_ })
    foreach ($row in $rows) {
        if ($row.user.login -cne $publisher) { continue }
        $match = [regex]::Match([string]$row.body, $receipt)
        if (-not $match.Success) { continue }
        $releases.Add([ordered]@{
            version    = $match.Groups[1].Value
            build      = $match.Groups[2].Value
            channel    = $match.Groups[3].Value
            comment_id = [long]$row.id
            created_at = ([datetime]$row.created_at).ToUniversalTime().ToString('yyyy-MM-ddTHH:mm:ssZ', [Globalization.CultureInfo]::InvariantCulture)
            url        = [string]$row.html_url
        })
    }
    if ($rows.Count -lt 50) { break }
    $page += 1
}

if ($releases.Count -eq 0) {
    throw "No publish receipts from $publisher were found on $repo. Remote 2.2.1 (16 Dec 2026) should be there: check the account's access before releasing."
}

$record = [ordered]@{
    source   = 'dev-lab'
    repo     = $repo
    read_at  = [DateTime]::UtcNow.ToString('yyyy-MM-ddTHH:mm:ssZ', [Globalization.CultureInfo]::InvariantCulture)
    read_by  = [string]$session.Login
    since    = $since
    releases = @($releases)
}
New-Item -ItemType Directory -Force -Path (Split-Path $Out) | Out-Null
$record | ConvertTo-Json -Depth 4 | Set-Content -LiteralPath $Out -Encoding utf8NoBOM

$highest = $releases | Sort-Object { [version]$_.version } -Descending | Select-Object -First 1
Write-Host "Published versions read from Dev Lab ($($releases.Count) receipts); highest $($highest.version) build $($highest.build)."
Write-Host "Written to $Out"
