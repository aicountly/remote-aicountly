# Releasing AICOUNTLY Remote for Windows

Building, signing, publishing, and the state of automatic updates. Nothing here
runs on a push or a merge.

## Where the version comes from

**One value.** `version` under `[workspace.package]` in `desktop/Cargo.toml`.

Everything else derives from it or is checked against it:

| | |
|---|---|
| `remote_core::AGENT_VERSION` | `env!("CARGO_PKG_VERSION")` |
| The About panel | `AGENT_VERSION` |
| `remote_devices.agent_version` | sent at enrolment and with every presence report |
| The service's `--version` | `env!("CARGO_PKG_VERSION")` |
| Installer metadata | `tauri.conf.json`'s `version` |
| The release tag and artifact names | the workflow input |

Three of those are separate files, so `build.ps1` and the release workflow both
**refuse to run** when `Cargo.toml`, `tauri.conf.json` and `package.json`
disagree, or when the requested version is not the one in the workspace. A
release tagged 1.2.0 containing a binary that reports 1.1.0 is the kind of
thing nobody notices until a support call.

To release 1.1.0, edit three lines and nothing else:

```
desktop/Cargo.toml            version = "1.1.0"
desktop/src-tauri/tauri.conf.json    "version": "1.1.0"
desktop/package.json                 "version": "1.1.0"
```

## Building

```powershell
cd desktop
pwsh -File scripts/windows/build.ps1           # unsigned: a development build
pwsh -File scripts/windows/build.ps1 -Sign     # signed all the way through
```

Which is, in order: build the service → stage it as a Tauri sidecar → `npm ci`
→ `tauri build` → report what was produced and whether each piece of it is
signed.

Output:

```
desktop/target/x86_64-pc-windows-msvc/release/bundle/nsis/*.exe
```

**NSIS only.** `installers/windows/hooks.nsh` — the service registration, the
data directory's ACLs, the sign-in Run key, and the uninstall cleanup that
removes the device key and config — is NSIS-specific, and WiX has no
equivalent wired up. An MSI built from the same `tauri.conf.json` installed
the binaries and nothing else: no service, no cleanup on uninstall. Building
one target that actually works beats building two where only one does — see
[DEVICE_ENROLMENT.md](DEVICE_ENROLMENT.md#uninstalling) for what the
uninstall is supposed to guarantee.

Without `-Sign` the script signs nothing, and can be run on any machine,
including one that has no business holding a signing credential.

### The application manifest, and how to edit it safely

`src-tauri/windows-app-manifest.xml` is what declares per-monitor-v2 DPI
awareness and `asInvoker`. It is embedded by `tauri-winres`, which does **not**
pass the file to the resource compiler: it writes one quoted RC string per
line, each trimmed, and the compiler concatenates them with no newlines. What
Windows parses is every line of that file joined by single spaces.

So the file must have **no XML declaration**. `<?xml ... ?>` has to be the very
first thing in a document, and after the join it is preceded by a space;
Windows then cannot build an activation context and every run of the binary
fails with `ERROR_SXS_CANT_GEN_ACTCTX` (14001) — "the application has failed to
start because its side-by-side configuration is incorrect" — before `main` is
reached. Nothing fails at build time, the installer builds and installs, and
the application simply will not start. Comments and non-ASCII characters are
out for the same reason: they are prose compiled into every shipped binary
through a quoting path with its own escaping rules. The reasoning lives in
`src-tauri/build.rs`, and `src-tauri/tests/app_manifest.rs` applies the same
transformation and checks the result.

## What "signed" has to mean

**Signing the installer is not signing the product.** The installer is a
container: by the time it exists, the application and the service have already
been packaged into it. A signature applied to the installer afterwards says
nothing about the two executables a customer actually runs, and they were the
ones SmartScreen complained about.

This was a real defect here, and the shape of it is worth remembering: the
release signed `bundle/nsis/*.exe` after the build, verified *that file*,
found it correctly signed and timestamped, and published an installer
containing two unsigned binaries. Every check passed. The check simply was not
looking at them.

So signing happens **during** the build. `build.ps1 -Sign` passes
`scripts/windows/sign.ps1` to the Tauri bundler as its `signCommand`, and the
bundler calls it, in this order, on:

1. `AicountlyRemote.exe` — the application;
2. `AicountlyRemoteService.exe` — the service sidecar;
3. the NSIS plugin DLLs that go inside the installer;
4. the uninstaller (through NSIS's `!uninstfinalize`);
5. the installer itself.

Each one before it is packaged into the next, which is the only order in which
the result is signed all the way down. `sign.ps1` still owns every credential
and still refuses to run without one, so `-Sign` with nothing configured fails
on the first binary rather than quietly producing an unsigned build.

`verify.ps1` is then run on the installer **and** on both executables, because
a verification that only reads the installer is the one that missed this.

## Signing

> **Two different credentials, and they are not interchangeable.**
>
> * an **Authenticode certificate** signs the executables and installers, and
>   is what Windows and SmartScreen check;
> * an **updater signing key** signs the update manifest, and is what the
>   Tauri updater checks before installing anything.
>
> Having one does not give you the other. Configuring the first does not enable
> automatic updates, and the updater's key is not a code-signing certificate.

### The supported paths

**Microsoft Trusted Signing** (recommended). The key never exists outside
Microsoft's HSM: there is no certificate file to leak, to rotate by hand, or to
find on somebody's laptop in three years. Certificates are short-lived and
issued per signing operation.

```
AICOUNTLY_SIGN_METHOD=trusted-signing
AICOUNTLY_SIGN_ENDPOINT=https://eus.codesigning.azure.net
AICOUNTLY_SIGN_ACCOUNT=<account name>
AICOUNTLY_SIGN_PROFILE=<certificate profile name>
AZURE_TENANT_ID / AZURE_CLIENT_ID / AZURE_CLIENT_SECRET
```

**An OV or EV Authenticode certificate**, installed in the runner's certificate
store and addressed by thumbprint. EV is on hardware and gets SmartScreen
reputation immediately; OV builds reputation over time and downloads will warn
until it does.

```
AICOUNTLY_SIGN_METHOD=certificate
AICOUNTLY_SIGN_THUMBPRINT=<40 hex characters>
```

### The Aicountly certificate: SSL.com eSigner, signed on the owner's PC

**Before every signed release, work through
[SIGNING_CHECKLIST.md](SIGNING_CHECKLIST.md).**

AICOUNTLY's certificate is an **SSL.com OV code signing certificate held in
eSigner** (SSL.com's cloud HSM). It is used through **eSigner CKA** in *Manual*
mode, loaded into the **Current User** store, so the `certificate` method above
signs with it — and CKA asks the owner for a fresh one-time code for **every
signature**. The TOTP secret never leaves the owner's authenticator.

SSL.com **enforces a pre-signing malware scan** on this certificate and will not
lift it: `signatures/signHash` refuses any hash that has not been scanned
("hash needs to be scanned first before submitting for signing"). `sign.ps1`
therefore scans each file with SSL.com **CodeSignTool `scan_code`** immediately
before signtool signs it, and signs only when SSL.com answers "You can proceed
signing this code object".

```
AICOUNTLY_SIGN_METHOD=certificate
AICOUNTLY_SIGN_THUMBPRINT=C3A39393FC2E3854EF0300679D2540266E0852D9
AICOUNTLY_SIGN_TIMESTAMP_URL=http://ts.ssl.com
AICOUNTLY_SIGN_SCAN=esigner
AICOUNTLY_ESIGNER_TOOL=C:\Tools\CodeSignTool
AICOUNTLY_ESIGNER_CREDENTIAL_ID=c09d624b-4a68-455d-95e6-b25fdd1a395f
AICOUNTLY_ESIGNER_USERNAME / AICOUNTLY_ESIGNER_PASSWORD   (set only by release-local.ps1)
```

Because the one-time code is typed by a person, releases are made with
`scripts/windows/release-local.ps1` on the owner's Windows PC, in two phases:

1. `-Phase unsigned -Commit <reviewed sha>`: checks the checkout is exactly that
   commit and clean, runs `cargo audit --deny warnings` (against a RustSec
   database fetched with git) and `npm audit --audit-level=high`, then
   builds with sign.ps1 in **`record`** mode — the build is configured exactly
   as the signed one, but every file the bundler would sign is hashed instead.
   The hashes go to `release-evidence/<version>-b<build>/` for review, and the
   unsigned files are scanned with the PC's antivirus.
2. `-Phase signed -Commit <same sha> -ApprovedBy <reviewer> -Username <SSL.com user>`:
   asks for the SSL.com password in a masked prompt (memory only, this run
   only), and builds again. sign.ps1 **refuses a file whose hash is not the
   approved one** (`AICOUNTLY_SIGN_APPROVED`), scans it, and signs it through
   CKA. Then verify.ps1, and a signed summary in the evidence folder.

Three things this process learned on its first run (2026-12-06):

- **Links must be reproducible.** The signed run relinks the app (build.ps1
  recopies the service, which reruns Tauri's build script), and the MSVC linker
  stamps each link with its time and a random PDB GUID, so the approved hash
  never matched. `desktop/.cargo/config.toml` links with `/Brepro`.
- **The build folder's `AicountlyRemote.exe` is not the shipped one.** Tauri
  patches the app with its bundle type, signs and packages that copy, then
  restores the unpatched, unsigned file. sign.ps1 therefore keeps a copy of
  every file as signed (`AICOUNTLY_SIGN_KEEP`, `release-evidence/.../signed-files/`)
  and the release verifies those: app, service, NSIS plugins, `uninstall.exe`
  and the installer.
- **A signing failure inside makensis does not stop the build.** `scan_code`
  refuses the uninstaller's `nsXXXX.tmp` name, and NSIS ignored the failing
  `!uninstfinalize`, producing an installer with an unsigned uninstaller.
  sign.ps1 now scans such a file as a byte-identical `.exe` copy, and
  release-local fails the release if the signing log contains any `FAILED`.

Whatever happens, the run ends by removing the password from the environment
and **deleting the CKA and CodeSignTool logs** — CKA writes OAuth access and
refresh tokens to `%APPDATA%\eSignerCKA\KSP\*.log` in plain text. CodeSignTool
receives the password as a command-line argument (it has no other way), so it is
visible to processes of the same Windows user for the seconds each scan takes;
it was checked not to appear in either tool's logs.

### A self-signed certificate is not a path

`sign.ps1` inspects the certificate and **refuses** one whose subject equals its
issuer. A self-signed signature satisfies a signature *check* while telling a
customer's machine nothing about who published the software — it is worse than
being honestly unsigned, because it looks like something.

### Timestamping

Every signature is timestamped (RFC 3161, `/tr` + `/td SHA256`). Without one a
signature stops verifying the day the certificate expires — including on
machines that downloaded the installer years earlier. `verify.ps1` fails a
release whose signature has no timestamp.

```powershell
# What the bundler runs per file, and what you can run by hand on one.
pwsh -File scripts/windows/sign.ps1   -Path target/.../bundle/nsis/*.exe

pwsh -File scripts/windows/verify.ps1 -Path `
  target/.../bundle/nsis/*.exe, `
  target/.../AicountlyRemote.exe, `
  src-tauri/binaries/AicountlyRemoteService-x86_64-pc-windows-msvc.exe
```

`verify.ps1` checks four things and exits non-zero on any of them: the
signature is valid, it is timestamped, the certificate is not self-signed, and
the digest is SHA-256. `sign.ps1` runs it on whatever it just signed and
**throws** if it fails — a signature that did not take used to be printed and
then ignored, because a script called with `&` that exits does not stop its
caller.

## The release workflow

`.github/workflows/release-windows.yml`. **`workflow_dispatch` only.** Its first
job calls `desktop-ci.yml` (formatting, Clippy and tests on Linux and Windows,
the interface's tests and build, advisories) on the commit being released; the
build job `needs:` it, so a red suite stops the release before anything is
signed.

| Input | |
|---|---|
| `version` | must equal the workspace version |
| `channel` | `sandbox`, `beta` or `production` |

| Channel | Signed | Published as | Retention |
|---|---|---|---|
| `sandbox` | no | a workflow artifact, labelled `UNSIGNED DEVELOPMENT BUILD` | 7 days |
| `beta` | yes | a GitHub **pre-release** | 90 days |
| `production` | yes | a GitHub release | 90 days |

`beta` and `production` run in the **`windows-release` GitHub Environment**,
which is where the signing secrets live and where required reviewers are
configured. A job that cannot reach that environment cannot sign — the
protection is GitHub's, not a check inside a script that somebody could edit.

An unsigned artifact becomes a GitHub release in **one way only, and by name**:
the `allow_unsigned` input, added for the time before a signing identity
exists. A build made with it says so in three places — the release notes
("This build is NOT code-signed"), an `UNSIGNED.txt` among the assets, and
`signed: false` in the manifest. Since 12 Dec 2026 (owner's decision) the app
still downloads and opens such a build from Update now, after the same host,
size and SHA-256 checks, and says on screen that the build is not code-signed;
nothing is done to make Windows or an antivirus look at it any less. Every
build published so far was made this way. Without that
input the publish step is `if: inputs.channel != 'sandbox'`, the build is
signed in the protected environment or the job fails, and the sandbox channel
ships a file next to the installer saying what it is.

Windows and macOS built from one commit share a release, and each workflow
**adds** its notes to it (`append_body`) rather than replacing the other's —
the release of build `202611132211` shows what happened before that: the Mac's
notes took the place of the Windows warning.

It touches neither cPanel deploy workflow. A desktop release does not go near
the web deployment.

### Setting up the environment

1. **Settings → Environments → New environment → `windows-release`.**
2. Add required reviewers, and restrict it to the branches you release from.
3. Variables (not secret): `AICOUNTLY_SIGN_METHOD`, and for Trusted Signing
   `AICOUNTLY_SIGN_ENDPOINT`, `AICOUNTLY_SIGN_ACCOUNT`,
   `AICOUNTLY_SIGN_PROFILE`. Optionally
   `AICOUNTLY_SIGN_TIMESTAMP_URL`.
4. Secrets: `AZURE_TENANT_ID`, `AZURE_CLIENT_ID`, `AZURE_CLIENT_SECRET` — or
   `AICOUNTLY_SIGN_THUMBPRINT` for the certificate path.

**No signing material is ever in this repository**, in a workflow input, or in
a file the build writes. A `.pfx` committed to a repository is a certificate
that has to be revoked.

## Automatic updates

**Not Tauri's updater — the application's own check.** Each time the window
opens it reads the manifest the website's download section reads, and offers
**Install update** when a newer version, or a later build of this one, is
published for this computer; the installer is downloaded, checked against the
manifest's size and SHA-256, and run (`desktop/crates/remote-core/src/update.rs`,
"The application reads the same manifest" in `PUBLISHING.md`). Nothing below
about `tauri-plugin-updater` changes because of it: that plugin, its signing
keys and its update feed are still not in the build.

`tauri-plugin-updater` is not a dependency, there is no `plugins.updater`
block in `tauri.conf.json`, and the window has no updater permission.

It used to be present and switched off — `active: false`, no endpoints, no
public key — waiting for the chain below. What ended that was
`cargo audit`: the plugin was the only thing pulling in `zip`, which carries
three advisories including a 9.1 critical (RUSTSEC-2026-0367/0368/0369, fixed
in a major release the plugin does not take yet). Carrying a critical
advisory inside a binary that runs as the signed-in person, for a feature
that was turned off, is not a trade worth making, so the dependency went
instead of being annotated. See `desktop/.cargo/audit.toml`.

Updating is therefore: the application's prompt, or download the new
installer and run it. Either way the installer stops the service first, so an
upgrade over a running installation is an ordinary install rather than a
reboot-required one. Installing a later build of the same version shows
NSIS's "already installed" page; **Add/Reinstall** is the choice that
replaces it.

### Putting it back

Four edits, and then the three things that were always the real blockers:

```
desktop/src-tauri/Cargo.toml              tauri-plugin-updater = "2"
desktop/src-tauri/src/lib.rs              .plugin(tauri_plugin_updater::Builder::new().build())
desktop/src-tauri/capabilities/default.json   "updater:default"
desktop/src-tauri/tauri.conf.json         the "plugins": { "updater": { … } } block
desktop/package.json                      @tauri-apps/plugin-updater
```

Check `cargo audit` at that point: re-adding the plugin re-adds `zip`, and
whether that is acceptable depends on which version the plugin has moved to
by then.

Turning the updater on without the whole chain in place would mean an agent
that downloads and installs something on the strength of an unauthenticated
manifest, on machines it can control. Three things are needed first, and none
of them exists yet:

1. **An updater keypair** — `npm run tauri signer generate`. The private half
   is a release secret (`TAURI_SIGNING_PRIVATE_KEY`); the public half goes in
   `tauri.conf.json`. Again: **this is not the Authenticode certificate.**
2. **Somewhere to host the manifest and the artifacts**, over HTTPS, at a
   stable URL. `AgentAdvisory.updateFeedUrl` is already carried by
   `GET /devices/me` so the deployment can name it rather than the binary
   hardcoding it.
3. **A release process that signs the manifest**, so the agent can verify it
   before installing. Tauri's updater does this check; what it cannot do is
   check a signature against a key nobody configured.

**No unsigned update will ever be executed** — today because there is no
updater at all, and after it returns because it verifies before it installs
and would have nothing to verify against until step 1 is done.

## Before the first production release

Genuinely blocking, and none of it is something code can decide:

- [ ] **Confirm the publisher against the certificate.** `bundle.publisher` is
      `Aicountly Interactive Services Private Limited` and `bundle.copyright`
      matches. When the certificate is issued, check its subject `O=` field
      reads exactly that; if the CA normalised the name, change
      `tauri.conf.json` to match the certificate, not the reverse.
- [ ] **A code-signing identity** — a Trusted Signing account, or an OV/EV
      certificate. Needs an organisation to be validated, which takes days to
      weeks.
- [ ] **The `windows-release` environment** configured as above.
- [ ] **A real end-to-end run on Windows.** Everything in this repository is
      compiled for Windows and checked by a Windows CI runner; the native
      Windows calls have not been *executed* on a Windows machine. See
      [TESTING.md](TESTING.md) and `desktop/tests/MANUAL.md`.
- [ ] **Cisco's codec on a real PC.** The installer carries no H.264 encoder;
      the application downloads Cisco's `openh264-2.6.0-win64.dll` on first
      start ([docs/legal/OPENH264.md](../legal/OPENH264.md)). On a clean
      Windows 10 and 11 machine, behind the customer's kind of proxy if there
      is one: the download completes, App settings shows OpenH264 2.6.0, a
      session shows a picture, switching it off deletes the DLL (or at the
      next start, if a session held it), and switching it on fetches it again.

## Checklist for a release that is ready

```
[ ] the three version strings agree
[ ] Desktop CI is green, including the Windows job
[ ] cargo audit and npm audit are clean
[ ] the manual pass in desktop/tests/MANUAL.md has been done on real Windows
[ ] Run workflow → channel: beta → installed and used on a clean machine
[ ] verify.ps1 passes on the downloaded artifacts, not only on the built ones
[ ] Run workflow → channel: production
[ ] the SHA256SUMS in the release match a fresh hash of the downloads
[ ] Run publish-downloads.yml → the download section on /remote offers it
```

A GitHub release is a build somebody can be sent. Making it a build somebody
can find is a separate, manual step — see [PUBLISHING.md](PUBLISHING.md).

## Before any release: a new version number and its notes

A release is refused unless its version number is new and `desktop/RELEASES.md` has an entry for it saying what is new and what changed. The rule and how it is enforced are at the top of [`desktop/RELEASES.md`](../../desktop/RELEASES.md); the check is `desktop/scripts/release-gate.mjs`.
