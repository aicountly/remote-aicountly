# Before signing a Windows release (SSL.com OV certificate)

Work through this **every time** AICOUNTLY Remote is signed with the AICOUNTLY
OV code signing certificate (SSL.com eSigner, signed on the owner's PC). Each
item is here because a release went wrong without it. The how and why are in
[WINDOWS_RELEASE.md](WINDOWS_RELEASE.md).

`release-local.ps1` runs `desktop/scripts/windows/preflight-signing.ps1` at the
start of both phases; it checks the machine-checkable items below (marked
**auto**) and stops on a failure. Run it on its own first to find problems
before a 10-minute build:

```powershell
pwsh -File desktop/scripts/windows/preflight-signing.ps1 -Commit <sha> -Phase signed
```

## 1. Source

- [ ] The release commit is reviewed and is the head of its Dev Lab PR. Record
      the full 40-character SHA; every later step uses it.
- [ ] **auto** The checkout is exactly that commit, with no local changes.
      (A line-ending-only rewrite of `src-tauri/Cargo.toml` by Tauri is ignored.)
- [ ] **auto** `desktop/.cargo/config.toml` links with `/Brepro`. Without it the
      signed run relinks the app with a new timestamp and PDB GUID, and the
      approved hash can never match.
- [ ] Tests pass locally on this PC (fmt, clippy `-D warnings`, `cargo test`,
      npm typecheck / test:scripts / build). The release itself runs
      `cargo audit --deny warnings` and `npm audit --audit-level=high`.

## 2. This PC

- [ ] **auto** git, node, npm, cargo, cargo-audit, pwsh, signtool on PATH.
      From a Bash shell, prepend `~/.cargo/bin` to PATH first.
- [ ] **auto** Certificate `C3A39393FC2E3854EF0300679D2540266E0852D9` in
      CurrentUser\My, not expired (warns inside 30 days: renewal is due
      **2027-11-24**), not self-signed.
- [ ] **auto** eSigner KSP installed; CodeSignTool (jar + bundled Java) at
      `C:\Tools\CodeSignTool`; eSigner CKA running.
- [ ] eSigner CKA shows **signed in**, **Manual** mode, **Current User** store.
      Sign out and back in if in doubt: a stale sign-in fails only at the first
      signature, with "The provided authorization grant is invalid, expired,
      revoked…".
- [ ] Authenticator at hand: **one one-time code per signed file** (9 for
      Remote as of December 2026: app, service, 5 NSIS plugin DLLs, uninstaller,
      installer).
- [ ] About 20 uninterrupted minutes; the PC must not sleep mid-run.

## 3. Unsigned phase

```powershell
pwsh -File desktop/scripts/windows/release-local.ps1 -Phase unsigned -Commit <sha>
```

- [ ] Audits clean, build succeeds.
- [ ] Scan the release folder with K7 (right-click → scan):
      `desktop\target\x86_64-pc-windows-msvc\release`.
- [ ] The owner approves the hashes in
      `release-evidence/<version>-b<build>/approved.sha256`.
      **Any new commit changes the build stamp**, so the app and service hashes
      need approving again: approve last, right before signing.

## 4. Signed phase

```powershell
pwsh -File desktop/scripts/windows/release-local.ps1 -Phase signed -Commit <same sha> -ApprovedBy '<who>, K7 clean, <date>' -Username <SSL.com user>
```

Run it in a terminal you can type into: it asks for the SSL.com password in a
masked prompt, and CKA opens a window per file for the one-time code.

- [ ] Password typed only into the masked prompt; never into chat, a file, a
      command line you keep, or CI.
- [ ] Every file: approved hash matches, SSL.com scan says "You can proceed
      signing this code object", signtool succeeds. SSL.com's malware scan is
      **mandatory** and cannot be switched off; files with an extension it does
      not know (NSIS's `nsXXXX.tmp` uninstaller) are scanned as a byte-identical
      `.exe` copy.
- [ ] The run ends with "Credentials removed from the environment; CKA and
      CodeSignTool logs deleted." (CKA keeps OAuth tokens in plain text in
      `%APPDATA%\eSignerCKA\KSP\*.log`.)

## 5. After signing

- [ ] `SIGNED-SUMMARY.txt`: **every** file in `signed-files/` is `Valid`,
      signer `C3A39393…`, timestamp SSL.com — including **`uninstall.exe`**.
      Do not judge by the build folder: Tauri restores an unsigned
      `AicountlyRemote.exe` there after packaging the signed copy.
- [ ] No `FAILED` line in `signing.log` (NSIS ignores a failed uninstaller
      signature and builds anyway; release-local now refuses).
- [ ] Windows Sandbox lifecycle test
      (`release-evidence/sandbox/lifecycle.wsb`): previous release installed,
      upgraded to the signed build, installed files are the signed copies,
      service runs, stops and restarts, uninstall, clean install, uninstall.
- [ ] The service is **registered and running** after install. A clean Windows has no
      Visual C++ runtime; a binary importing `VCRUNTIME140.dll` cannot start, and the
      installer only logs a failed registration. Check with
      `dumpbin /dependents` that neither exe imports `VCRUNTIME*.dll` or `MSVCP*.dll`.
- [ ] A reboot test on a real machine or VM (Sandbox cannot reboot): the
      service starts on its own.
- [ ] Evidence posted on the Dev Lab PR: commit, build, approver, signed
      hashes, per-file status, lifecycle result.
- [ ] Publishing anywhere public is a separate, explicit owner decision.
