# Remote desktop downloads publisher (S0)

Publishes AICOUNTLY Remote desktop builds to `downloads.aicountly.com/remote/`.
It replaced the GitHub workflow `publish-downloads.yml`, switched off at the Dev Lab cutover
(16 Dec 2026) and since removed. Remote 2.2.0 was the first build published this way.

It is installed on S0, root-owned, at `/opt/aicountly-beta-releases/remote-downloads-v1/`.
This folder is the source of record. S0 never runs code straight from this repository:
a change here is reviewed and merged first, then the operator copies it to S0 (see Installing).

## How a build gets published

1. **Build and put together on the PC** (`docs/desktop/PUBLISHING.md`, "Running it"):
   Windows with `desktop/scripts/windows/release-local.ps1`, macOS with the GitHub build-only
   workflow `.github/workflows/desktop-macos-dmgs.yml` (same commit, same build number), then
   `desktop/scripts/stage-release.ps1`, which checks both are one release and runs
   `make-manifest.mjs --zip-windows`. S0 has no Node, so the manifest is made there:

   ```powershell
   pwsh -File desktop/scripts/stage-release.ps1 -Evidence release-evidence/2.3.0-b<build> -WindowsInstaller "<installer>" -MacFolder release-evidence/2.3.0-b<build>/mac-in -Channel beta -Unsigned
   ```

   It leaves `release-evidence/<version>-b<build>/publish/` with `staging/` (the installers,
   the installer's `.zip`, one `SHA256SUMS.txt` and the `UNSIGNED-*.txt` notices) and
   `manifest.json`, and prints the commands below with the manifest's SHA-256 filled in.
2. **Copy it to S0**:

   ```sh
   scp -r release-evidence/2.3.0-b<build>/publish aicountly-s0:remote-2.3.0-b<build>
   ```

3. **Stage on S0** (operator, root):

   ```sh
   sudo /usr/bin/python3 -I /opt/aicountly-beta-releases/remote-downloads-v1/publish.py stage remote-2.3.0-b<build>/staging remote-2.3.0-b<build>/manifest.json
   ```

   Every installer must match the manifest and `SHA256SUMS`, and nothing else may be in the
   folder. The version must be higher than every version Remote ever published: the live
   manifest, every version folder on S01 and every manifest under `history/`. A version that
   is not higher is refused here and again when the owner's command is carried out
   (`version_<v>_is_not_higher_than_published_<highest>`). Its own folder on S01 does not count
   unless that version was live once, so a publish that failed after uploading can be retried.
   The build is copied to `/var/lib/aicountly-beta-releases/remote-downloads-v1/staging/<manifest-sha256>/`,
   and the exact owner command is printed.
4. **The owner approves** by posting that command, unedited, as a comment on any issue or
   PR of `aicountly/remote-aicountly` on Dev Lab:

   ```
   /publish downloads 2.3.0 b<build> <manifest-sha256>
   ```

5. **The timer publishes** within a minute (`aicountly-remote-downloads.timer`). It replies on the
   same issue or PR with the result.

## What the timer checks before anything reaches S01

- The comment is by the Dev Lab owner (`/etc/aicountly-pr-sync/forgejo-owner.json`), matches
  the command exactly, was never edited, and is less than 48 hours old.
- It is not older than `activated-at`, and it has not been tried before. Each comment gets one
  attempt; post a new one to retry.
- `/etc/aicountly-local-authority.json` still grants `remote-aicountly` the
  `downloads-production` profile. The Dev Lab repository is still the pinned private
  repository, and `main`'s protection is not weaker than the pin.
- The release window is open: 8 PM to 8 AM IST, like every production release. A daytime
  command waits, and its attempt is not spent. An admin waiver opens the window for one
  manifest, for at most two hours. Put it in
  `/etc/aicountly-beta-releases/remote-downloads-window-waiver.json`:
  `{"profile": "remote-aicountly--downloads-production", "manifest_sha256": "…", "reason": "…", "granted_utc": "…", "expires_utc": "…"}`.
- The staged manifest still has the SHA-256 in the command, and the command's version and build match it.
- The version is still higher than every version ever published (see step 3).

## What happens on S01

`transaction.py` runs through the broker login for `remote-aicountly--downloads-production`
(S0 key in `/root/aicountly-lab-bootstrap/batch-deploy-keys/`). It runs as `downloadsaic` in the
web-only sandbox and can touch only `public_html/remote/`.

1. `files` writes the version's files into `remote/<version>/`. This is write-once: a file
   that is already there must hold the same bytes, or the publish stops. No manifest names
   these files yet, so nobody downloads them at this point.
2. S0 fetches every installer back over HTTPS and compares size and SHA-256.
3. S0 saves the live manifest under `history/`. `manifest` then replaces `remote/manifest.json`,
   but only if the live file is still the one S0 just read, and only if every file the new
   manifest names is on disk with that size and hash.
4. S0 fetches `manifest.json` over HTTPS and checks that it is the new one.

The website (`aicountly.com/remote`) and the in-app updater read that manifest. Publishing
a build is still not releasing it: see "Publishing is not releasing" in `docs/desktop/PUBLISHING.md`.

## Rollback

The files of earlier versions stay on the host. Only the manifest moves back:

```sh
sudo ls /var/lib/aicountly-beta-releases/remote-downloads-v1/history/
sudo /usr/bin/python3 -I /opt/aicountly-beta-releases/remote-downloads-v1/publish.py rollback /var/lib/aicountly-beta-releases/remote-downloads-v1/history/<file>.json
```

Rollback is break-glass: the operator runs it without an owner command, and it goes through
the same S01 checks. It only ever restores a manifest that was live before.

## Other commands

| Command | Does |
| --- | --- |
| `publish.py inspect` | Read-only: the live manifest and the versions on S01 |
| `publish.py check <manifest.json>` | Fetches every file the manifest names over HTTPS and checks it |
| `publish.py --check-config` | Checks the installation, the key, `activated-at`, the authority pin and branch protection |

Every S01 call and every owner command is logged to
`/var/lib/aicountly-beta-releases/remote-downloads-v1/receipts.jsonl`.

## Tests

Run both on S0, as root, from a throwaway copy of this folder. They only use temporary folders:

```sh
python3 -I test_tx.py        # S01 side: write-once, refusals, manifest switch and rollback
python3 -I test_publish.py   # S0 gate: owner, edits, age, one attempt, window, waiver, authority, version
```

## Installing or updating on S0

```sh
D=/opt/aicountly-beta-releases/remote-downloads-v1
sudo install -d -o root -g root -m 0755 $D
sudo install -o root -g root -m 0755 publish.py $D/publish.py
sudo install -o root -g root -m 0644 transaction.py $D/transaction.py
sudo install -o root -g root -m 0644 aicountly-remote-downloads.service aicountly-remote-downloads.timer /etc/systemd/system/
sudo restorecon -R $D /etc/systemd/system/aicountly-remote-downloads.*
# first install only: commands older than this are ignored
date -u +%Y-%m-%dT%H:%M:%S+00:00 | sudo install -m 0600 /dev/stdin /var/lib/aicountly-beta-releases/remote-downloads-v1/activated-at
sudo /usr/bin/python3 -I $D/publish.py --check-config
sudo systemctl daemon-reload && sudo systemctl enable --now aicountly-remote-downloads.timer
```
