# Publishing a release to downloads.aicountly.com

How a Remote desktop release gets from a reviewed commit on the AICOUNTLY Dev Lab
to a download somebody can find. Everything happens on Dev Lab, the owner's PC
and S0, except one step: **the macOS build runs on a GitHub macOS runner, and
only the build** (the owner's rule for every AICOUNTLY desktop app; Connect does
the same with `desktop-macos-zips.yml`). GitHub runs no tests, holds no secrets,
makes no release and publishes nothing.

| Step | Where | What |
|---|---|---|
| Version and notes | Dev Lab PR | the three version strings and `desktop/RELEASES.md` |
| Published versions | PC, Dev Lab session | `desktop/scripts/devlab-published.ps1` |
| Windows | PC | `desktop/scripts/windows/release-local.ps1` |
| macOS | GitHub, build only | `.github/workflows/desktop-macos-dmgs.yml` |
| Together | PC | `desktop/scripts/stage-release.ps1` |
| Publish | S0, owner command on Dev Lab | `scripts/ops/s0/remote-downloads-v1` |

Building an installer and publishing one are different decisions, and nobody
should be able to make a release downloadable by merging something.

## Where a release goes

```
downloads.aicountly.com/
  remote/
    manifest.json                               what the website reads
    1.0.0/
      Aicountly-Remote-1.0.0-b202610301030-x64-Setup.exe
      Aicountly-Remote-1.0.0-b202610301030-arm64.dmg
      Aicountly-Remote-1.0.0-b202610301030-x64.dmg
      SHA256SUMS.txt
```

Each version has its own directory and each build its own file names.
Publishing 1.1.0 cannot disturb 1.0.0, a link that worked yesterday still
works, and a rollback is a matter of pointing `manifest.json` at files that
are already there — nothing is deleted from the host by a publish.

## Every build has a number

The version only moves when a release is decided on, so several builds go out
as the same version. Each build is numbered with the time of the commit it was
built from, UTC, to the minute — `yyyyMMddHHmm`, e.g. `202610301030` — and the
number is in:

* the binary (`AICOUNTLY_REMOTE_BUILD` → `remote_core::AGENT_BUILD`), shown in
  **App settings → About → Build** and in the log's first line;
* every installer's file name, `Aicountly-Remote-<version>-b<build>-<arch>…`;
* the release-local.ps1 evidence folder, `release-evidence/<version>-b<build>/`;
* the manifest (`files[].build`), which is what the application's update check
  compares.

It exists because the downloads host serves an installer as `immutable` for a
year (`site/.htaccess` in aicountly/aicountly-downloads). When every 1.0.0
build was published as `Aicountly-Remote-1.0.0-x64-Setup.exe`, a browser that
had fetched one build was handed the same file again for every later one: a
person reinstalling "the latest" got the build they were replacing, with
nothing on screen to tell them so. A new number is a new URL, so that cannot
happen, and the number in About says which build is installed.

`release-local.ps1` and `desktop-macos-dmgs.yml` compute the number the same
way, so a Windows and a macOS build of one commit share it, and
`stage-release.ps1` refuses to put two builds that do not share commit,
version and build into one release.

The host belongs to `aicountly/aicountly-downloads`, which owns its landing
page and its `.htaccess` and deliberately cannot delete the installers. The
download section on `aicountly.com/remote` reads `remote/manifest.json` and
offers whatever it names.

## The application reads the same manifest

AICOUNTLY Remote checks `remote/manifest.json` itself each time its window
opens (`desktop/crates/remote-core/src/update.rs`). If the manifest's version
is newer than the installed one — or the same version in a later build — *and*
names a build for that computer's operating system, the window offers
**Install update** or **Skip**, and keeps
an **Update now** banner up until it is updated. Install update downloads the
installer for that OS and architecture from
`downloads.aicountly.com/remote/<version>/`, checks its size and SHA-256
against the manifest, opens it (the NSIS installer on Windows, the disk image
on macOS) and closes the application so it can be replaced.

So publishing the manifest is also what tells every installed copy to update,
and:

* **publish once every platform of the version is built.** A release with no
  build for an OS is not an update for it, so a manifest naming only the
  Windows build prompts Windows and leaves Macs on the old version until the
  manifest is published again with the Mac build in it.
* **a rollback stops the prompt** but does not downgrade anybody: only a
  *newer* version, or a later build of the installed one, is ever offered. A
  local build has no number and is only ever offered a newer version.
* **a `sandbox` manifest is never offered.** Nor is a manifest for another
  product, or one whose version does not parse.

A check that cannot reach the host, or cannot read the manifest, is treated
as "up to date": the application opens and works exactly as it would have.

## The published file names

Tauri calls the bundle `AICountly Remote_1.0.0_x64-setup.exe`, with a space in
it. The website refuses a file name that is not a single safe path segment,
which is the right rule.

So each installer is named `Aicountly-Remote-<version>-b<build>-<arch>-Setup.exe`
(or `…-<arch>.dmg`) as it is collected (by `stage-release.ps1` for Windows, by
`desktop-macos-dmgs.yml` for macOS), and `desktop/scripts/make-manifest.mjs` reads the build back
out of the name and derives the published name from the product, version,
build and architecture instead of carrying it over from the build. A name with
no build in it — a release from before builds were numbered — publishes as it
always did. Authenticode signs a file's contents and not its name, so the
rename costs nothing — `verify.ps1` passes on the renamed file exactly as it
did on the built one.

## Running it

The example is Remote 2.3.0. Run each command in PowerShell 7 on the PC unless
it says otherwise. `<sha>` is the full merged Dev Lab commit, `<build>` its
time (both printed by step 4).

1. **Version and notes are merged on Dev Lab.** The three version strings agree
   and are higher than every published version, and `desktop/RELEASES.md` has
   the version's entry. That is a normal reviewed Dev Lab PR.
2. **A clean checkout of exactly that commit**, in a new folder:

   ```powershell
   devlab login
   devlab clone -Repo remote-aicountly
   ```

3. **Read the published versions from Dev Lab**, in that same signed-in window
   with `&` (the file is good for six hours):

   ```powershell
   & ./desktop/scripts/devlab-published.ps1
   ```

4. **Windows**: `release-local.ps1` (the phases, the scan and the signing are in
   [WINDOWS_RELEASE.md](WINDOWS_RELEASE.md)). Its first lines print the version,
   the build and the evidence folder, and its release gate refuses a version
   that is not higher than every published one.

   ```powershell
   pwsh -File desktop/scripts/windows/release-local.ps1 -Phase unsigned -Commit <sha>
   ```

5. **macOS, on GitHub, build only.** Push the same commit to a GitHub branch
   named `mac-build/…`. The push starts `desktop-macos-dmgs.yml` from the
   workflow file inside that commit. Nothing else in this repository runs on a
   push. This is the owner's step: agents never touch GitHub.

   ```powershell
   git push https://github.com/aicountly/remote-aicountly.git "<sha>:refs/heads/mac-build/remote-2.3.0-b<build>"
   ```

   ```powershell
   gh run list --repo aicountly/remote-aicountly --workflow desktop-macos-dmgs.yml --limit 3
   ```

   ```powershell
   gh run watch <run id> --repo aicountly/remote-aicountly
   ```

   ```powershell
   gh run download <run id> --repo aicountly/remote-aicountly --name remote-macos-dmgs --dir release-evidence/2.3.0-b<build>/mac-in
   ```

   The artifact holds `Aicountly-Remote-2.3.0-b<build>-{arm64,x64}.dmg`,
   `SHA256SUMS-macos.txt`, `UNSIGNED-macos.txt` and `BUILT_FROM.txt` (commit,
   version, build), and is kept for 7 days.

6. **Put both together**, with the manifest. This checks that the macOS build is
   the same commit, version and build as the Windows one, that every file matches
   its checksums, and that the installer is the one release-local.ps1 recorded.
   It then runs `make-manifest.mjs --zip-windows`.

   ```powershell
   pwsh -File desktop/scripts/stage-release.ps1 -Evidence release-evidence/2.3.0-b<build> -WindowsInstaller "desktop/target/x86_64-pc-windows-msvc/release/bundle/nsis/AICountly Remote_2.3.0_x64-setup.exe" -MacFolder release-evidence/2.3.0-b<build>/mac-in -Channel beta -Unsigned
   ```

   Leave out `-Unsigned` for a signed Windows build, and point
   `-WindowsInstaller` at the signed copy in
   `release-evidence/<version>-b<build>/signed-files/`. It prints the next three
   commands with the manifest's SHA-256 filled in.
7. **Publish from S0**: copy, stage (the operator, root), then the owner posts
   `/publish downloads <version> b<build> <manifest-sha256>` on Dev Lab. The
   publisher refuses a version that is not higher than every version ever
   published, at staging and again at publish time. A timer publishes within a
   minute in the release window (8 PM to 8 AM IST). Steps, checks and rollback
   are in `scripts/ops/s0/remote-downloads-v1/README.md`.
8. Make sure `REMOTE_DESKTOP_RELEASED` is `true` on `aicountly/aicountly-com`
   and that site has been deployed (see "Publishing is not releasing" below).
9. Load `https://aicountly.com/remote#download`. The cards should name the new
   version, and the SHA-256 shown there should match `SHA256SUMS.txt` from the
   downloads host. The page caches for ten minutes, so give it a moment.

A rollback is `publish.py rollback` with a manifest saved under its `history/`
(see its README). The files are still on the host; only the manifest moves.

## The order of the steps, which is the safety property

The website cannot check that the files a manifest names are really there —
they are on another host. So the S0 publisher does it instead, and in this order:

1. the installers go up, into the version's own directory;
2. every one of them is fetched back from the public HTTPS URL a visitor would
   use, and must answer `200` with the exact size the manifest claims;
3. and only then does the manifest go up.

A manifest naming a file is the publisher's word that it already looked.
Nothing may write the manifest first, and nothing writes it at all if step 2
did not pass. If it fails, the files stay uploaded and the download page goes
on showing nothing, which is the correct outcome: no button is better than a
broken one.

`make-manifest.mjs` is the second lock. It computes every hash from the file
itself, cross-checks `SHA256SUMS.txt` and refuses to publish if the two
disagree, refuses a build whose architecture it cannot read from its name,
refuses two builds that would take one published name, and refuses a directory
with no installer in it. It is tested in Dev Lab CI (`npm run test:scripts`).

## macOS

`desktop-macos-dmgs.yml` builds both architectures on `macos-latest`,
**ad-hoc signed**: the app is sealed, so macOS runs it once the person allows
it, but nothing vouches for who built it. It checks that each app verifies
(`codesign --verify --deep --strict`), is the architecture its name says
(`lipo`) and that each disk image is sound (`hdiutil verify`). It writes
`UNSIGNED-macos.txt` beside them, so `make-manifest.mjs` publishes them as
unsigned and the download page says so.

It cannot run `release-gate.mjs` in full, because GitHub cannot reach Dev Lab.
It checks the release notes (`--notes-only`) and that the three version strings
agree. The version is checked against what is published by `release-local.ps1`
for the same commit and by the S0 publisher.

A Developer ID signature and notarisation would need the certificate and an
Apple key where the app is signed. The owner's rule is that GitHub holds no
secrets, so until the owner decides where Mac signing happens, every Mac
build is ad-hoc. What a signed build must pass is unchanged:
`codesign --verify`, `spctl --assess` and `xcrun stapler validate`, and only
then a `NOTARISED-macos.txt` beside the disk images (the positive word
`make-manifest.mjs` needs before it calls a disk image signed).

`build-macos-test.yml` is the owner's manual Apple Silicon test build for the
control companion. It is not a release.

### One release, both platforms

Windows and macOS of one version are built from one commit, share its build
number and are published together, in one manifest: a manifest naming only one
platform prompts that platform to update and leaves the other on the old
version. Because a published version can never be published again, publishing
one platform first would leave the other with no way to follow.

The two cannot share a checksum file. macOS writes `SHA256SUMS-macos.txt`;
`make-manifest.mjs` reads every `SHA256SUMS*.txt` it finds and replaces them
with one `SHA256SUMS.txt` under the published names.

## Publishing without a certificate

Both platforms can be published unsigned, deliberately: Remote 2.2.0 and 2.2.1
were. It exists for one situation, a certificate that has not arrived or a
signing step that has not been set up, and it is the same thing Connect does.

* Windows: `release-local.ps1 -Phase unsigned` builds without signing, and
  `stage-release.ps1 -Unsigned` writes `UNSIGNED-windows.txt`. SmartScreen
  shows "Windows protected your PC" on first run.
* macOS: always ad-hoc for now (above), with `UNSIGNED-macos.txt`. Gatekeeper
  blocks the first launch; the person allows it from System Settings → Privacy
  & Security.

The manifest does **not** take anyone's word for this. `make-manifest.mjs`
reads the Windows binary's own certificate table (data directory entry 4) and
reports `signed` from the file. A disk image cannot answer for itself (only
Apple's tools can, on a Mac), so it is reported signed only beside
`NOTARISED-macos.txt`, which nothing writes until a notarising build exists.

The download page then shows the warning beside the button, with the SHA-256
under it. `includes/remote-downloads.php` in `aicountly/aicountly-com` carries
the reasoning and the instruction to narrow the rule again once a certificate
exists.

**This is a stopgap, not a position.** An unsigned remote-access agent asks
people to click past exactly the dialog that would warn them about an
impersonation of it. Replace it with a signed build as soon as one exists.

## Requiring an update

`stage-release.ps1 -MinimumBuild` (`make-manifest.mjs --minimum-build`) takes a
build number, `yyyyMMddHHmm`. It is written into the manifest as `minimumBuild`, and every app build older
than it shows **Update required** with no Skip (remote-core `update.rs`,
`required`; the window's `Updates.tsx`) until the newer build is installed. A
running session is not interrupted: the app says so in a banner and asks when
the session ends. An open window checks again every six hours.

- Leave it empty and updating stays a choice (Update available, with Skip).
- Only builds that carry the check can be forced: from Remote 2.0 on. Builds
  published before it (b202612061640 and older) only ever show Update
  available.
- It is refused when it is newer than every build being published, which no
  machine could meet. A platform whose newest build is older than the minimum
  (the Mac, today) is not required to update.
- An unsigned Windows build is not installed by the app itself: Update
  required then sends the person to the download page.

## Publishing is not releasing

A published manifest is not a visible download. `aicountly.com` has its own
switch, `REMOTE_DESKTOP_RELEASED` in `includes/remote-downloads.php`, and
while it is `false` the download section shows both platforms as coming soon
whatever is on the downloads host. Releasing the desktop app means changing
that line in a reviewed commit on `aicountly/aicountly-com`, and then
deploying that site — it is deliberately not something a build can do.

## Until the certificate is issued

The downloads host redirects to HTTPS unconditionally and has no HTTP
fallback, so until a certificate is installed for it these URLs do not work at
all. That is the correct failure for a host that serves installers: the one
file where a man-in-the-middle matters most is the one somebody is about to run
as themselves.

What that means in practice:

* **The download section stays hidden.** The website fetches the manifest over
  verified HTTPS and renders nothing if that fails, so no visitor is ever sent
  to a certificate warning. There is no workaround to add here and none should
  be added.
* **A publish gets as far as the files.** The upload works; fetching them back
  over HTTPS fails, so the manifest is withheld and the publisher replies on
  Dev Lab with the failure. Post a new owner command once the certificate is
  in place.
* **cPanel AutoSSL can issue one for free in the meantime**, as soon as the
  subdomain's DNS resolves to the server: SSL/TLS Status → Run AutoSSL. An
  ordered certificate can replace it later without anything in either
  repository changing. The host's `.htaccess` already lets
  `/.well-known/` through for the ACME challenge, and both deploys protect it.

## Before any release: a new version number and its notes

A release is refused unless its version is higher than every version already published and `desktop/RELEASES.md` has an entry for it saying what is new and what changed. The rule and how it is enforced are at the top of [`desktop/RELEASES.md`](../../desktop/RELEASES.md). The checks are `desktop/scripts/release-gate.mjs` (published versions read from Dev Lab by `desktop/scripts/devlab-published.ps1`) and, again, the S0 publisher.
