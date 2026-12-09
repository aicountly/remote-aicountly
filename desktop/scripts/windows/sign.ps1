<#
.SYNOPSIS
    Authenticode-sign the AICountly Remote binaries and installers.

.DESCRIPTION
    Signing is separate from building on purpose. This script is the only one
    that touches a signing credential, it takes every one of them from the
    environment rather than from a file or a parameter default, and it refuses
    to run rather than falling back to something weaker.

    Two supported paths, and the script picks whichever the environment
    configures:

      * **Microsoft Trusted Signing** (formerly Azure Code Signing) — the
        recommended path. Nothing to store: the key never exists outside
        Microsoft's HSM, and there is no certificate file to leak, rotate by
        hand, or find on somebody's laptop three years later. Configured with
        AICOUNTLY_SIGN_METHOD=trusted-signing plus the Azure variables below.

      * **An OV/EV Authenticode certificate** in the Windows certificate store,
        addressed by thumbprint. Configured with
        AICOUNTLY_SIGN_METHOD=certificate and AICOUNTLY_SIGN_THUMBPRINT.
        The certificate itself is never a repository file and never a
        workflow input; it is installed on the runner by the environment.

    A self-signed certificate is NOT a supported path and this script will not
    use one. A self-signed signature satisfies a signature *check* while
    telling a customer's machine nothing about who published the software,
    which is worse than being honestly unsigned.

    Everything signed is timestamped (RFC 3161). Without a timestamp a
    signature stops verifying the day the certificate expires, and every
    installer already downloaded becomes untrusted at once.

.PARAMETER Path
    Files to sign. Accepts wildcards.

.EXAMPLE
    pwsh -File scripts/windows/sign.ps1 -Path target/x86_64-pc-windows-msvc/release/bundle/nsis/*.exe
#>

[CmdletBinding()]
param(
    [Parameter(Mandatory = $true)]
    [string[]] $Path
)

$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest

# Everything this script says also goes to a file, when the caller names one.
#
# The Tauri bundler runs this script per binary and captures its output:
# tauri-bundler's `output_ok` pipes stdout and stderr, logs each line at
# **debug** level, and on a non-zero exit returns `failed to run pwsh` and
# nothing else. So a signtool failure inside the bundler -- a refused
# credential, a missing file, anything -- reaches a release log as four words
# with no cause attached. That is exactly what happened: a release run died
# here and said only `failed to bundle project: failed to run pwsh`.
#
# `build.ps1` names the file and prints it when the bundler fails.
$log = $env:AICOUNTLY_SIGN_LOG

function Write-Signing {
    param([string] $Message)

    Write-Host $Message

    if ($log) {
        Add-Content -Path $log -Value $Message -Encoding utf8 -ErrorAction SilentlyContinue
    }
}

# `break` in a trap re-throws and stops the script, which is what we want: the
# reason reaches the log on its way out instead of disappearing into the
# bundler's debug stream.
trap {
    if ($log) {
        Add-Content -Path $log -Value "FAILED: $_" -Encoding utf8 -ErrorAction SilentlyContinue
    }

    break
}

# Every signing value is trimmed, and a value that is only whitespace counts
# as absent.
#
# These arrive as GitHub environment variables, where a value pasted with a
# leading space looks identical to one without in the settings UI and is fatal
# here. A release run reached Azure with
#
#     "CertificateProfileName": " pno@aicountly.com"
#
# and was refused, and the space was invisible in every place a person would
# have looked for it.
function Get-SigningValue {
    param([string] $Name)

    $value = [System.Environment]::GetEnvironmentVariable($Name)

    if ([string]::IsNullOrWhiteSpace($value)) { return $null }

    return $value.Trim()
}

# RFC 3161. A signature without one expires with the certificate; with one it
# keeps verifying for the life of the timestamp authority's own certificate.
$timestampUrl = Get-SigningValue 'AICOUNTLY_SIGN_TIMESTAMP_URL'
if (-not $timestampUrl) { $timestampUrl = 'http://timestamp.digicert.com' }

$method = Get-SigningValue 'AICOUNTLY_SIGN_METHOD'

if (-not $method) {
    throw @'
No signing method is configured, so nothing was signed.

Set AICOUNTLY_SIGN_METHOD to one of:

  trusted-signing   Microsoft Trusted Signing. Also set:
                      AZURE_TENANT_ID, AZURE_CLIENT_ID, AZURE_CLIENT_SECRET
                      AICOUNTLY_SIGN_ENDPOINT      e.g. https://eus.codesigning.azure.net
                      AICOUNTLY_SIGN_ACCOUNT
                      AICOUNTLY_SIGN_PROFILE

  certificate       An OV/EV Authenticode certificate already installed in the
                    runner's certificate store. Also set:
                      AICOUNTLY_SIGN_THUMBPRINT

Self-signed certificates are not a supported production path. See
docs/desktop/WINDOWS_RELEASE.md.
'@
}

# The bundler substitutes the file it has just produced for `%1` **verbatim**,
# while making every other relative argument absolute (tauri-bundler's
# `sign_command_custom`). That path is relative to the bundler's working
# directory, which is not necessarily this script's: the sidecar arrives as
# `binaries\AicountlyRemoteService-<triple>.exe`, relative to `src-tauri`, and
# the uninstaller arrives from inside makensis, from somewhere else again. So a
# pattern that matches nothing here is tried against the roots this build
# actually uses before it is called a failure.
$desktopRoot = (Resolve-Path (Join-Path $PSScriptRoot '..' '..')).Path

$roots = @(
    (Get-Location).Path,
    $desktopRoot,
    (Join-Path $desktopRoot 'src-tauri')
) | Select-Object -Unique

Write-Signing "sign.ps1: $($Path -join ', ')"
Write-Signing "  working directory: $((Get-Location).Path)"

$files = @()
foreach ($pattern in $Path) {
    $matched = @(Get-ChildItem -Path $pattern -File -ErrorAction SilentlyContinue)

    if ($matched.Count -eq 0 -and -not [System.IO.Path]::IsPathRooted($pattern)) {
        foreach ($root in $roots) {
            $candidate = @(Get-ChildItem -Path (Join-Path $root $pattern) -File -ErrorAction SilentlyContinue)

            if ($candidate.Count -gt 0) {
                Write-Signing "  resolved against $root"
                $matched = $candidate
                break
            }
        }
    }

    $files += $matched
}

if ($files.Count -eq 0) {
    throw @"
Nothing matched: $($Path -join ', ')

Working directory: $((Get-Location).Path)
Roots tried:       $($roots -join '; ')
"@
}

function Resolve-SignTool {
    <#
        signtool.exe is part of the Windows SDK and is not on PATH by default.
        The newest one found is used: older ones predate the Trusted Signing
        dlib interface.
    #>
    $onPath = Get-Command signtool.exe -ErrorAction SilentlyContinue
    if ($onPath) { return $onPath.Source }

    $roots = @(
        "${env:ProgramFiles(x86)}\Windows Kits\10\bin",
        "$env:ProgramFiles\Windows Kits\10\bin"
    ) | Where-Object { $_ -and (Test-Path $_) }

    $candidates = foreach ($root in $roots) {
        Get-ChildItem -Path $root -Recurse -Filter signtool.exe -ErrorAction SilentlyContinue |
            Where-Object { $_.FullName -match '\\x64\\' }
    }

    $newest = $candidates | Sort-Object FullName -Descending | Select-Object -First 1
    if (-not $newest) {
        throw 'signtool.exe was not found. Install the Windows SDK signing tools.'
    }

    return $newest.FullName
}

function Get-RefusalHint {
    <#
        A 403 is the one signtool failure whose cause is nowhere in signtool's
        own output: the body is empty, and the stack trace is Azure's client
        library. Both causes are things a person has to go and change, so they
        are named here rather than left to be rediscovered.
    #>
    param($Output)

    if (-not ($Output -match '403' -or $Output -match 'Forbidden')) { return '' }

    return @"


Azure refused the request with 403. Two things cause that, and the Metadata
block above shows which values were sent:

  * The signing identity is not allowed to sign. The app registration behind
    AZURE_CLIENT_ID needs the "Artifact Signing Certificate Profile Signer"
    role on the signing account -- named "Trusted Signing Certificate
    Profile Signer" in tenants that predate the rename. It is granted in
    that account's Access control (IAM) and is separate from creating the
    client secret.

  * CodeSigningAccountName or CertificateProfileName does not name a real
    account and profile in that endpoint's region. Both are Azure resource
    names -- not an email address, a subscription name, or a user.
"@
}

# ------------------------------------------------------------------ record
#
# The unsigned half of a reviewed release (release-local.ps1). The bundler is
# run exactly as for a signed build -- same signCommand, so the same embedded
# configuration and the same binaries -- but nothing is signed: each file the
# bundler WOULD sign is hashed and appended to AICOUNTLY_SIGN_RECORD. Those
# hashes are what a reviewer approves before anything is signed, and the
# signed build is then held to them (AICOUNTLY_SIGN_APPROVED, below).
if ($method -eq 'record') {
    $record = Get-SigningValue 'AICOUNTLY_SIGN_RECORD'
    if (-not $record) { throw 'AICOUNTLY_SIGN_METHOD=record needs AICOUNTLY_SIGN_RECORD (a file to append to).' }

    foreach ($file in $files) {
        $hash = (Get-FileHash $file.FullName -Algorithm SHA256).Hash.ToLowerInvariant()
        Add-Content -Path $record -Value "$hash  $($file.Name)" -Encoding utf8
        Write-Signing "  recorded $hash  $($file.Name) (not signed)"
    }

    exit 0
}

# ------------------------------------------------------- approved hashes
#
# When AICOUNTLY_SIGN_APPROVED names a SHA256SUMS-style file, a file whose name
# appears in it is signed only if its current hash is one of the approved ones.
# Names not listed (the uninstaller and the installer, which only exist once
# the signed files are inside them) are not held to a hash here; they are
# built by the bundler from files that were.
function Assert-Approved {
    param([System.IO.FileInfo] $File)

    $approvedPath = Get-SigningValue 'AICOUNTLY_SIGN_APPROVED'
    if (-not $approvedPath) { return }
    if (-not (Test-Path $approvedPath)) { throw "AICOUNTLY_SIGN_APPROVED points at a missing file: $approvedPath" }

    $expected = @(Get-Content $approvedPath | Where-Object { $_ -match '^([0-9a-fA-F]{64})\s+\*?(.+)$' } |
        ForEach-Object { if ($_ -match '^([0-9a-fA-F]{64})\s+\*?(.+)$' -and $Matches[2].Trim() -eq $File.Name) { $Matches[1].ToLowerInvariant() } })

    if ($expected.Count -eq 0) { return }

    $actual = (Get-FileHash $File.FullName -Algorithm SHA256).Hash.ToLowerInvariant()
    if ($expected -notcontains $actual) {
        throw @"
$($File.Name) is not the file that was approved.

  approved: $($expected -join ', ')
  actual:   $actual

The build produced a different binary from the reviewed unsigned build, so it
is not signed. Re-run the unsigned build and have the new hashes approved.
"@
    }

    Write-Signing "  approved hash matches: $actual"
}

# ------------------------------------------------------- eSigner malware scan
#
# SSL.com enforces a pre-signing malware scan on the Aicountly certificate: its
# signing service refuses any hash that has not been scanned ("hash needs to be
# scanned first before submitting for signing"). Each file is therefore scanned
# with SSL.com's CodeSignTool `scan_code` immediately before signtool signs it
# through eSigner CKA.
#
# CodeSignTool takes the account password only as a command-line argument. It
# reaches this script through the environment of the release run, set by
# release-local.ps1 from a masked prompt and removed when the run ends; it is
# never written to a file, and every line of CodeSignTool's output is masked
# before it is logged.
function Invoke-EsignerScan {
    param([System.IO.FileInfo] $File)

    if ((Get-SigningValue 'AICOUNTLY_SIGN_SCAN') -ne 'esigner') { return }

    $tool = Get-SigningValue 'AICOUNTLY_ESIGNER_TOOL'
    $username = Get-SigningValue 'AICOUNTLY_ESIGNER_USERNAME'
    $password = [System.Environment]::GetEnvironmentVariable('AICOUNTLY_ESIGNER_PASSWORD')
    $credentialId = Get-SigningValue 'AICOUNTLY_ESIGNER_CREDENTIAL_ID'

    foreach ($required in @(
            @{ Name = 'AICOUNTLY_ESIGNER_TOOL'; Value = $tool },
            @{ Name = 'AICOUNTLY_ESIGNER_USERNAME'; Value = $username },
            @{ Name = 'AICOUNTLY_ESIGNER_PASSWORD'; Value = $password },
            @{ Name = 'AICOUNTLY_ESIGNER_CREDENTIAL_ID'; Value = $credentialId })) {
        if ([string]::IsNullOrEmpty($required.Value)) {
            throw "AICOUNTLY_SIGN_SCAN=esigner needs $($required.Name)."
        }
    }

    # Java and the jar directly, not CodeSignTool.bat: through the batch file
    # the password would pass through cmd.exe, which mangles &, ^, % and !.
    $java = Get-ChildItem $tool -Recurse -Filter java.exe -ErrorAction SilentlyContinue |
        Where-Object { $_.FullName -match '\\bin\\java\.exe$' } | Select-Object -First 1
    $jar = Get-ChildItem (Join-Path $tool 'jar') -Filter 'code_sign_tool*.jar' -ErrorAction SilentlyContinue |
        Sort-Object Name -Descending | Select-Object -First 1
    if (-not $java) { throw "The Java runtime bundled with CodeSignTool was not found under $tool" }
    if (-not $jar) { throw "code_sign_tool*.jar was not found under $tool\jar" }

    Write-Signing "Scanning $($File.Name) with eSigner (pre-signing malware scan)..."

    # scan_code judges a file by its extension and refuses anything it does not
    # sign ("Unsupported file format for signing - tmp"). The uninstaller is
    # exactly that: makensis hands it over as %TEMP%\nsXXXX.tmp, and NSIS
    # ignores a failing !uninstfinalize, so on 2026-12-06 an installer was
    # built around an unsigned uninstaller. The scan clears a hash, not a
    # name, so such a file is scanned as a byte-identical .exe copy.
    $scanTarget = $File.FullName
    $scanCopyDir = $null
    if ($File.Extension -notmatch '^\.(exe|dll|sys|msi|msix|appx|cab|cat|ps1|psm1|ocx|jar)$') {
        $scanCopyDir = Join-Path ([System.IO.Path]::GetTempPath()) ("aicountly-scan-" + [guid]::NewGuid().ToString('N'))
        New-Item -ItemType Directory -Path $scanCopyDir | Out-Null
        $scanTarget = Join-Path $scanCopyDir ([System.IO.Path]::GetFileNameWithoutExtension($File.Name) + '.exe')
        Copy-Item -LiteralPath $File.FullName -Destination $scanTarget
        Write-Signing "  scanning it as $([System.IO.Path]::GetFileName($scanTarget)) (identical bytes)"
    }

    $previous = $ErrorActionPreference
    $ErrorActionPreference = 'Continue'
    Push-Location $tool
    try {
        $output = & $java.FullName -jar $jar.FullName scan_code "-username=$username" "-password=$password" `
            "-credential_id=$credentialId" "-input_file_path=$scanTarget" 2>&1
        $exit = $LASTEXITCODE
    }
    finally {
        Pop-Location
        $ErrorActionPreference = $previous
        if ($scanCopyDir) { Remove-Item -LiteralPath $scanCopyDir -Recurse -Force -ErrorAction SilentlyContinue }
    }

    $text = @()
    foreach ($line in $output) {
        $masked = "$line".Replace($password, '********')
        $text += $masked
        Write-Signing "  $masked"
    }

    # CodeSignTool does not reliably signal failure through its exit code, so
    # a pass is only what SSL.com says a pass is:
    #   "code object is not a malware. You can proceed signing this code object"
    # Anything else -- an error, a finding, or no verdict at all -- stops the
    # release. (Matching on the word "malware" alone would refuse the pass
    # message itself.)
    $joined = $text -join "`n"
    $passed = $joined -match '(?i)you can proceed signing this code object'
    if ($exit -ne 0 -or -not $passed -or $joined -match '(?i)\berror\b') {
        throw "The eSigner scan of $($File.Name) did not pass (exit $exit). Nothing was signed."
    }
}

$signtool = Resolve-SignTool
Write-Signing "signtool: $signtool"

switch ($method) {
    'trusted-signing' {
        # `Get-Item env:NAME` only asked whether the variable existed, so a
        # variable set to a space satisfied it.
        foreach ($name in 'AZURE_TENANT_ID', 'AZURE_CLIENT_ID', 'AZURE_CLIENT_SECRET',
                          'AICOUNTLY_SIGN_ENDPOINT', 'AICOUNTLY_SIGN_ACCOUNT', 'AICOUNTLY_SIGN_PROFILE') {
            if (-not (Get-SigningValue $name)) {
                throw "$name is not set, and Trusted Signing needs it."
            }
        }

        # The dlib is the Trusted Signing client. It is installed by the
        # release workflow rather than committed, because a signing client is
        # somebody else's software to keep current.
        $dlib = Get-SigningValue 'AICOUNTLY_SIGN_DLIB'
        if (-not $dlib -or -not (Test-Path $dlib)) {
            throw 'AICOUNTLY_SIGN_DLIB must point at Azure.CodeSigning.Dlib.dll.'
        }

        # Written next to the artifacts and deleted afterwards: it names an
        # endpoint, an account and a profile, and no secret. The credential
        # itself stays in the environment where signtool's Azure client reads
        # it.
        $metadata = Join-Path ([System.IO.Path]::GetTempPath()) 'aicountly-trusted-signing.json'
        @{
            Endpoint               = Get-SigningValue 'AICOUNTLY_SIGN_ENDPOINT'
            CodeSigningAccountName = Get-SigningValue 'AICOUNTLY_SIGN_ACCOUNT'
            CertificateProfileName = Get-SigningValue 'AICOUNTLY_SIGN_PROFILE'
        } | ConvertTo-Json | Set-Content -Path $metadata -Encoding utf8

        try {
            foreach ($file in $files) {
                Write-Signing "Signing $($file.Name)..."

                # Captured rather than left to the console, because the console
                # is the bundler's debug stream. `2>&1` on a native command
                # turns its stderr into error records, which with
                # ErrorActionPreference=Stop would throw before the exit code
                # is read -- hence the narrow Continue around this one call.
                $previous = $ErrorActionPreference
                $ErrorActionPreference = 'Continue'
                try {
                    $output = & $signtool sign /v /fd SHA256 /tr $timestampUrl /td SHA256 `
                        /dlib $dlib /dmdf $metadata $file.FullName 2>&1
                    $exit = $LASTEXITCODE
                }
                finally {
                    $ErrorActionPreference = $previous
                }

                foreach ($line in $output) { Write-Signing "  $line" }

                if ($exit -ne 0) {
                    throw "signtool failed on $($file.Name) (exit $exit).$(Get-RefusalHint $output)"
                }
            }
        }
        finally {
            Remove-Item $metadata -Force -ErrorAction SilentlyContinue
        }
    }

    'certificate' {
        $thumbprint = Get-SigningValue 'AICOUNTLY_SIGN_THUMBPRINT'
        if (-not $thumbprint) {
            throw 'AICOUNTLY_SIGN_THUMBPRINT is not set.'
        }

        # Refuse a self-signed certificate rather than producing a signature
        # that looks valid and vouches for nobody.
        $certificate = Get-ChildItem Cert:\CurrentUser\My, Cert:\LocalMachine\My -ErrorAction SilentlyContinue |
            Where-Object { $_.Thumbprint -eq $thumbprint } |
            Select-Object -First 1

        if (-not $certificate) {
            throw "No certificate with thumbprint $thumbprint is installed on this machine."
        }

        if ($certificate.Subject -eq $certificate.Issuer) {
            throw @"
The certificate with thumbprint $thumbprint is self-signed.

A self-signed signature satisfies a signature check while telling a customer's
machine nothing about who published the software. It is not a production
signing path here and this script will not use one.
"@
        }

        foreach ($file in $files) {
            Assert-Approved -File $file
            Invoke-EsignerScan -File $file

            Write-Signing "Signing $($file.Name)..."

            # Captured for the same reason as the Trusted Signing path above.
            $previous = $ErrorActionPreference
            $ErrorActionPreference = 'Continue'
            try {
                $output = & $signtool sign /v /fd SHA256 /tr $timestampUrl /td SHA256 `
                    /sha1 $thumbprint $file.FullName 2>&1
                $exit = $LASTEXITCODE
            }
            finally {
                $ErrorActionPreference = $previous
            }

            foreach ($line in $output) { Write-Signing "  $line" }

            if ($exit -ne 0) { throw "signtool failed on $($file.Name) (exit $exit)." }
        }
    }

    default {
        throw "AICOUNTLY_SIGN_METHOD=$method is not one this script knows."
    }
}

Write-Signing ''
Write-Signing 'Verifying...'

# Verifying after signing is not ceremony: a signature that did not take, or
# took without a timestamp, is one a customer discovers rather than the release
# process.
#
# The exit code is checked rather than trusted. `verify.ps1` reports a failure
# by exiting non-zero, and a script called with `&` that exits does not stop
# its caller — so without this, "Verifying..." printed FAILED and signing
# reported success, which is the one outcome the verification exists to
# prevent. It matters more now that the Tauri bundler calls this script per
# binary: a throw here stops the build rather than packaging the binary.
& (Join-Path $PSScriptRoot 'verify.ps1') -Path ($files | ForEach-Object { $_.FullName })

if ($LASTEXITCODE -ne 0) {
    throw 'The signature did not verify. Nothing here is fit to publish.'
}

# A copy of each file exactly as it was signed, for the release evidence.
# The build folder cannot serve: Tauri patches AicountlyRemote.exe with its
# bundle type, signs and packages that copy, then restores the unpatched,
# unsigned one; and the uninstaller only ever exists as a temporary file.
$keep = Get-SigningValue 'AICOUNTLY_SIGN_KEEP'
if ($keep) {
    New-Item -ItemType Directory -Force -Path $keep | Out-Null
    foreach ($file in $files) {
        $name = if ($file.Name -match '^ns[A-Za-z0-9]+\.tmp$') { 'uninstall.exe' } else { $file.Name }
        Copy-Item -LiteralPath $file.FullName -Destination (Join-Path $keep $name) -Force
        Write-Signing "  kept a copy as $name"
    }
}
