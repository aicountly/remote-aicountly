//! Is there a newer AICountly Remote than this one, and fetching it if so.
//!
//! There is no second release feed. The website's download section already
//! reads one file — `https://downloads.aicountly.com/remote/manifest.json`,
//! written by `desktop/scripts/make-manifest.mjs` and published by
//! `.github/workflows/publish-downloads.yml` only after every file it names
//! has been fetched back over HTTPS at the size it claims. That file is the
//! release feed: what it names is what a person would download from the page
//! today, so it is exactly what this offers.
//!
//! Three properties this holds on to:
//!
//!   * **never in the way.** A check that cannot reach the host, or reads
//!     something it does not understand, is "no update", not an error the
//!     window has to explain. The application works the same either way.
//!   * **only newer.** Versions are compared as semver; an unparseable
//!     version on either side is never "newer", so a malformed manifest
//!     cannot nag anybody. Several builds go out as the same version, so for
//!     the same version the build number decides (`crate::AGENT_BUILD`): a
//!     later build is offered, the same or an earlier one never is, and a
//!     local build — which has no number — is only ever offered a newer
//!     version.
//!   * **nothing runs that was not verified.** The installer is fetched from
//!     the downloads host under the name the manifest gives it, its size and
//!     SHA-256 are checked against the manifest, and only a file that matches
//!     both is handed back to be opened. Nothing about what to fetch comes
//!     from the window.
//!
//! **Unsigned builds are installed in the application too** (owner's decision,
//! 12 Dec 2026). Until then a build the manifest marked `signed: false` was
//! announced but never fetched: the person was sent to the download page to
//! download, unzip and run the very same file by hand. That protected nobody —
//! the page and this module read one manifest on one host over HTTPS — and it
//! made every beta update a chore. So the installer is now offered whatever
//! its signature, and [`UpdateInstaller::signed`] carries the publisher's
//! answer to the window, which says plainly beside the button that the build
//! is not code-signed and that the operating system will ask before it runs.
//! What "verified" means here is unchanged and worth stating exactly: the file
//! is the one the manifest on `downloads.aicountly.com` describes, byte for
//! byte. It is the trust of downloading from that page by hand, no more. The
//! manifest itself is not signed and no code signature is checked on this
//! machine before the installer is opened; closing that needs a publisher key,
//! and is still open.

use std::path::{Path, PathBuf};
use std::time::Duration;

use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

/// The file the website's download section reads.
pub const UPDATE_MANIFEST_URL: &str = "https://downloads.aicountly.com/remote/manifest.json";

/// Where each version's installers live: `<base>/<version>/<file>`, exactly
/// as the publish workflow uploads and verifies them.
pub const DOWNLOADS_BASE_URL: &str = "https://downloads.aicountly.com/remote";

/// The download page, for when there is no installer this build can fetch
/// for itself — and for anyone who would rather download it by hand.
pub const DOWNLOAD_PAGE_URL: &str = "https://aicountly.com/remote#download";

/// How long the launch check may take. Short: it runs while the window opens,
/// and a slow host must not be noticed.
const CHECK_TIMEOUT: Duration = Duration::from_secs(10);

/// How long fetching an installer may take, end to end. Installers are over
/// a hundred megabytes, so this is about a stalled transfer, not a slow one.
const DOWNLOAD_TIMEOUT: Duration = Duration::from_secs(30 * 60);

/// What can go wrong. The window never shows a check failure — only a failed
/// install, which a person asked for and is waiting on.
#[derive(Debug, thiserror::Error)]
pub enum UpdateError {
    /// The host could not be reached, or the transfer broke off.
    #[error("The update could not be downloaded: {0}")]
    Transport(String),
    /// The host answered with something other than the file.
    #[error("The update server answered {0}.")]
    Status(u16),
    /// The manifest was not one this build can read.
    #[error("The update information could not be read: {0}")]
    Manifest(String),
    /// What arrived is not what the manifest describes.
    #[error("The downloaded update did not match what was published, so it was not opened.")]
    Mismatch,
    /// Writing it to disk failed.
    #[error("The update could not be saved: {0}")]
    Io(String),
    /// A zipped installer was not the one-file archive the publisher makes.
    #[error("The downloaded update could not be unpacked: {0}.")]
    Archive(&'static str),
}

/// `manifest.json`, as `make-manifest.mjs` writes it. Only what this reads.
#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
pub struct ReleaseManifest {
    /// `remote`.
    pub product: String,
    /// The published version, e.g. `1.1.0`.
    pub version: String,
    /// `production`, `beta` or `sandbox`.
    #[serde(default)]
    pub channel: String,
    /// The oldest build (`yyyyMMddHHmm`) that may still be used. A build older than this must
    /// update before it is used again; the publisher sets it (`publish-downloads.yml`
    /// `minimum_build`). Absent: every build may carry on, and updating stays a choice.
    #[serde(default, rename = "minimumBuild")]
    pub minimum_build: Option<String>,
    /// One entry per published build.
    pub files: Vec<ReleaseFile>,
}

/// One published build.
#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
pub struct ReleaseFile {
    /// `windows` or `macos`.
    pub platform: String,
    /// `x64` or `arm64`.
    pub arch: String,
    /// `installer`, `disk-image`, `zipped-installer` or `archive`.
    pub kind: String,
    /// The published name, e.g.
    /// `Aicountly-Remote-1.0.0-b202610301030-x64-Setup.exe`.
    pub file: String,
    /// Which build of the version this is (`yyyyMMddHHmm`). Missing from a
    /// manifest written before builds were numbered.
    #[serde(default)]
    pub build: Option<String>,
    /// Bytes.
    pub size: u64,
    /// Lower-case hex.
    pub sha256: String,
    /// Whether the published binary carries a real code signature.
    ///
    /// make-manifest.mjs does not take this on trust: for Windows it reads the PE
    /// certificate table, and for Mac it requires the release to carry a positive signing
    /// result. Its own comment records why — the flag used to be the caller's word, the
    /// caller said "signed" for every beta, and every unsigned Mac build was published as
    /// signed. It was written into the manifest and then never read here.
    ///
    /// `None` means a manifest written before the field existed. Since 12 Dec 2026 this
    /// no longer decides whether the installer is offered — see the module comment — only
    /// what the window says about it ([`UpdateInstaller::signed`]).
    #[serde(default)]
    pub signed: Option<bool>,
}

/// A newer version, as the window is told about it.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UpdateInfo {
    /// What is installed.
    pub current_version: String,
    /// Which build of it, when it has a number.
    pub current_build: Option<String>,
    /// What is published.
    pub latest_version: String,
    /// Which build of it, when the manifest says.
    pub latest_build: Option<String>,
    /// The installer for this operating system and architecture, if the
    /// release has one.
    pub installer: Option<UpdateInstaller>,
    /// Where a person downloads it by hand.
    pub download_page_url: String,
    /// This build is older than the publisher's minimum and the update reaches it: the window
    /// asks for the update with no Skip.
    pub required: bool,
}

/// The one file that installs the update on this machine.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UpdateInstaller {
    /// Its published name.
    pub file: String,
    /// Where it is downloaded from.
    pub url: String,
    /// Bytes, from the manifest.
    pub size: u64,
    /// SHA-256, from the manifest.
    pub sha256: String,
    /// What the file is: `installer` (a Windows Setup.exe), `disk-image` (a
    /// macOS .dmg) or `zipped-installer` (a Windows Setup.exe inside a .zip,
    /// which [`UpdateChecker::fetch`] unpacks).
    pub kind: String,
    /// Whether the publisher says the binary carries a code signature.
    ///
    /// `false` is not a refusal: the installer is downloaded, verified and
    /// opened all the same (module comment). It is what makes the window say,
    /// before anything is fetched, that this build is not code-signed and the
    /// operating system will ask to confirm. Only a manifest that says `true`
    /// is believed; one written before the field existed is described as
    /// unsigned, because nothing here can tell.
    pub signed: bool,
}

/// How far a download has got, for the window's progress line.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct DownloadProgress {
    /// Bytes written so far.
    pub received: u64,
    /// Bytes the manifest says the file has.
    pub total: u64,
}

/// This build's platform and architecture, in the manifest's words. `None`
/// on a platform no installer is published for.
#[must_use]
pub fn current_platform() -> Option<(&'static str, &'static str)> {
    let platform = match std::env::consts::OS {
        "windows" => "windows",
        "macos" => "macos",
        _ => return None,
    };

    let arch = match std::env::consts::ARCH {
        "x86_64" => "x64",
        "aarch64" => "arm64",
        _ => return None,
    };

    Some((platform, arch))
}

/// Whether `latest` is a newer version than `installed`.
///
/// Semver precedence, so `1.10.0` is newer than `1.9.0` and `1.1.0` is newer
/// than `1.1.0-beta.1`. Either side failing to parse is "not newer": a
/// manifest this build cannot read must never produce a prompt.
#[must_use]
pub fn is_newer(installed: &str, latest: &str) -> bool {
    match (
        semver::Version::parse(installed.trim().trim_start_matches('v')),
        semver::Version::parse(latest.trim().trim_start_matches('v')),
    ) {
        (Ok(installed), Ok(latest)) => latest > installed,
        _ => false,
    }
}

/// Whether two versions are the same release, by semver precedence.
fn is_same_version(installed: &str, latest: &str) -> bool {
    match (
        semver::Version::parse(installed.trim().trim_start_matches('v')),
        semver::Version::parse(latest.trim().trim_start_matches('v')),
    ) {
        (Ok(installed), Ok(latest)) => latest.cmp_precedence(&installed).is_eq(),
        _ => false,
    }
}

/// A build number as the release workflows write it: the commit's time,
/// `yyyyMMddHHmm`, digits only.
fn parse_build(value: &str) -> Option<u64> {
    let value = value.trim();

    if value.len() != 12 || !value.bytes().all(|byte| byte.is_ascii_digit()) {
        return None;
    }

    value.parse().ok()
}

/// Whether `latest` is a later build than `installed`, of the same version.
///
/// Both have to be numbers. A local build has none and is never offered the
/// same version again, and a manifest from before builds were numbered never
/// offers one.
#[must_use]
pub fn is_newer_build(installed: Option<&str>, latest: Option<&str>) -> bool {
    match (
        installed.and_then(parse_build),
        latest.and_then(parse_build),
    ) {
        (Some(installed), Some(latest)) => latest > installed,
        _ => false,
    }
}

/// What a manifest means for this installation: `Some` only when it
/// publishes a newer version — or a later build of the same one — **for this
/// platform**.
///
/// A release that carries no build for this operating system is not an
/// update for it — Windows and macOS are built by separate workflows, and a
/// Windows-only release must not prompt a Mac. A build for this platform but
/// another architecture is still an update; it has no installer this build
/// may fetch for itself, so the window sends the person to the download page.
///
/// A build the publisher marked unsigned **is** offered, marked as such
/// ([`UpdateInstaller::signed`]); see the module comment for why.
#[must_use]
pub fn evaluate(
    manifest: &ReleaseManifest,
    installed: &str,
    installed_build: Option<&str>,
    platform: &str,
    arch: &str,
    base_url: &str,
) -> Option<UpdateInfo> {
    if manifest.product != "remote" || manifest.channel == "sandbox" {
        return None;
    }

    let for_platform: Vec<&ReleaseFile> = manifest
        .files
        .iter()
        .filter(|file| file.platform == platform && is_installable(platform, &file.kind))
        .collect();

    if for_platform.is_empty() {
        return None;
    }

    // `signed == Some(false)` used to be a reason not to offer the file at all. It is not any
    // more (module comment; owner's decision of 12 Dec 2026): the same file was one click
    // away on the download page, fetched over the same HTTPS from the same host.
    //
    // NOT a supply-chain defence, and it is worth being plain about that: the manifest
    // itself is unsigned, so whoever can write it can write any `signed` and any sha256.
    // Closing that needs a publisher key and an on-machine signature check before
    // execution, neither of which exists yet — recorded as a blocker, not implied here.
    let fetchable = |file: &&&ReleaseFile| {
        file.arch == arch && is_safe_file_name(&file.file) && is_sha256(&file.sha256)
    };

    // The installer itself when the release has one; the same installer in a .zip only
    // when that is all there is for this architecture.
    let candidate = for_platform
        .iter()
        .filter(fetchable)
        .find(|file| file.kind != ZIPPED_INSTALLER)
        .or_else(|| {
            for_platform
                .iter()
                .filter(fetchable)
                .find(|file| unzipped_name(&file.file).is_some())
        });

    // The build this machine would get: its own installer's, or — when there
    // is none to fetch for this architecture — the newest of the platform's,
    // which is what the download page would hand it.
    let latest_build = match candidate {
        Some(file) => file
            .build
            .as_deref()
            .filter(|build| parse_build(build).is_some()),
        None => for_platform
            .iter()
            .filter_map(|file| file.build.as_deref())
            .filter(|build| parse_build(build).is_some())
            .max_by_key(|build| parse_build(build)),
    };

    let newer = is_newer(installed, &manifest.version)
        || (is_same_version(installed, &manifest.version)
            && is_newer_build(installed_build, latest_build));

    if !newer {
        return None;
    }

    let installer = candidate.map(|file| UpdateInstaller {
        file: file.file.clone(),
        url: format!(
            "{}/{}/{}",
            base_url.trim_end_matches('/'),
            manifest.version.trim(),
            file.file
        ),
        size: file.size,
        sha256: file.sha256.to_ascii_lowercase(),
        kind: file.kind.clone(),
        signed: file.signed == Some(true),
    });

    // Required only when this build is older than the minimum AND what this platform would get
    // meets it: a Mac whose newest published build is older than a Windows-led minimum is not
    // told it must install something that does not exist yet.
    let minimum = manifest
        .minimum_build
        .as_deref()
        .filter(|build| parse_build(build).is_some());
    let required = minimum.is_some_and(|minimum| {
        is_newer_build(installed_build, Some(minimum))
            && (is_newer(installed, &manifest.version)
                || !is_newer_build(latest_build, Some(minimum)))
    });

    Some(UpdateInfo {
        current_version: installed.to_owned(),
        current_build: installed_build.map(str::to_owned),
        latest_version: manifest.version.trim().to_owned(),
        latest_build: latest_build.map(str::to_owned),
        installer,
        download_page_url: DOWNLOAD_PAGE_URL.to_owned(),
        required,
    })
}

/// `make-manifest.mjs --zip-windows`: a Windows installer, byte for byte, as
/// the one file in a .zip.
const ZIPPED_INSTALLER: &str = "zipped-installer";

/// A Windows installer (bare or zipped) or a macOS disk image — what a person
/// installs from.
fn is_installable(platform: &str, kind: &str) -> bool {
    matches!(kind, "installer" | "disk-image")
        || (platform == "windows" && kind == ZIPPED_INSTALLER)
}

/// The one file a zipped installer may hold: `<stem>-Setup.zip` holds
/// `<stem>-Setup.exe`, which is how `make-manifest.mjs` names both. `None` for
/// a name that is not such a zip, so nothing else is ever unpacked.
fn unzipped_name(zip_name: &str) -> Option<String> {
    let stem = zip_name.strip_suffix("-Setup.zip")?;

    (!stem.is_empty() && is_safe_file_name(zip_name)).then(|| format!("{stem}-Setup.exe"))
}

/// One path segment, of the characters `make-manifest.mjs` publishes names
/// in. It becomes both a URL path segment and a file name on this machine,
/// so nothing that could leave either is accepted.
fn is_safe_file_name(name: &str) -> bool {
    !name.is_empty()
        && name.len() <= 128
        && !name.starts_with('.')
        && name
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'.' | b'-' | b'_'))
}

fn is_sha256(value: &str) -> bool {
    value.len() == 64 && value.bytes().all(|byte| byte.is_ascii_hexdigit())
}

/// Checks for, and fetches, updates.
#[derive(Debug, Clone)]
pub struct UpdateChecker {
    http: reqwest::Client,
    manifest_url: String,
    base_url: String,
}

impl UpdateChecker {
    /// The checker for the published feed.
    pub fn new() -> Result<Self, UpdateError> {
        Self::with_urls(UPDATE_MANIFEST_URL, DOWNLOADS_BASE_URL)
    }

    /// A checker against another feed. For tests; the application only ever
    /// uses [`UpdateChecker::new`].
    pub fn with_urls(manifest_url: &str, base_url: &str) -> Result<Self, UpdateError> {
        let http = reqwest::Client::builder()
            .connect_timeout(CHECK_TIMEOUT)
            .user_agent(format!(
                "AicountlyRemote/{} ({})",
                crate::AGENT_VERSION,
                std::env::consts::OS
            ))
            // The publish workflow verifies every file at its own URL with
            // no redirect followed; anything else answering is not it.
            .redirect(reqwest::redirect::Policy::none())
            .build()
            .map_err(|error| UpdateError::Transport(error.to_string()))?;

        Ok(Self {
            http,
            manifest_url: manifest_url.to_owned(),
            base_url: base_url.to_owned(),
        })
    }

    /// Read the published manifest.
    pub async fn manifest(&self) -> Result<ReleaseManifest, UpdateError> {
        let response = self
            .http
            .get(&self.manifest_url)
            // Never a cached answer: the manifest changes in place.
            .header("Cache-Control", "no-cache")
            .timeout(CHECK_TIMEOUT)
            .send()
            .await
            .map_err(|error| UpdateError::Transport(error.to_string()))?;

        if !response.status().is_success() {
            return Err(UpdateError::Status(response.status().as_u16()));
        }

        response
            .json::<ReleaseManifest>()
            .await
            .map_err(|error| UpdateError::Manifest(error.to_string()))
    }

    /// Whether there is a newer version, or a later build of this one, for
    /// this platform.
    pub async fn check(
        &self,
        installed: &str,
        installed_build: Option<&str>,
        platform: &str,
        arch: &str,
    ) -> Result<Option<UpdateInfo>, UpdateError> {
        let manifest = self.manifest().await?;

        Ok(evaluate(
            &manifest,
            installed,
            installed_build,
            platform,
            arch,
            &self.base_url,
        ))
    }

    /// Download an installer into `dir` and verify it against the manifest.
    ///
    /// Written to `<file>.part` and renamed only once its size and SHA-256
    /// both match, so a file under the installer's own name in `dir` is
    /// always one that was verified. Anything that does not match is deleted.
    pub async fn download(
        &self,
        installer: &UpdateInstaller,
        dir: &Path,
    ) -> Result<PathBuf, UpdateError> {
        self.download_with_progress(installer, dir, |_| {}).await
    }

    /// Download, verify and — for a zipped installer — unpack: the path that
    /// comes back is the file to open.
    ///
    /// The .zip is verified against the manifest exactly as an installer is,
    /// and only then read. It must hold the one file its own name promises
    /// (`unzipped_name`), stored, with a matching CRC-32; that file is written
    /// beside it under that fixed name — never under a name taken from the
    /// archive — and the .zip is removed.
    pub async fn fetch(
        &self,
        installer: &UpdateInstaller,
        dir: &Path,
        progress: impl FnMut(DownloadProgress),
    ) -> Result<PathBuf, UpdateError> {
        let expected = if installer.kind == ZIPPED_INSTALLER {
            Some(unzipped_name(&installer.file).ok_or(UpdateError::Mismatch)?)
        } else {
            None
        };

        let path = self
            .download_with_progress(installer, dir, progress)
            .await?;

        let Some(expected) = expected else {
            return Ok(path);
        };

        let unpacked = extract_single_installer(&path, dir, &expected).await;
        let _ = tokio::fs::remove_file(&path).await;

        unpacked
    }

    /// [`UpdateChecker::download`], telling `progress` how far it has got.
    pub async fn download_with_progress(
        &self,
        installer: &UpdateInstaller,
        dir: &Path,
        mut progress: impl FnMut(DownloadProgress),
    ) -> Result<PathBuf, UpdateError> {
        if !is_safe_file_name(&installer.file) || !is_sha256(&installer.sha256) {
            return Err(UpdateError::Mismatch);
        }

        tokio::fs::create_dir_all(dir)
            .await
            .map_err(|error| UpdateError::Io(error.to_string()))?;

        let target = dir.join(&installer.file);
        let partial = dir.join(format!("{}.part", installer.file));

        let result = self.fetch_into(installer, &partial, &mut progress).await;

        if let Err(error) = result {
            let _ = tokio::fs::remove_file(&partial).await;
            return Err(error);
        }

        // Replacing a previous attempt at the same version, verified or not.
        let _ = tokio::fs::remove_file(&target).await;
        tokio::fs::rename(&partial, &target)
            .await
            .map_err(|error| UpdateError::Io(error.to_string()))?;

        Ok(target)
    }

    async fn fetch_into(
        &self,
        installer: &UpdateInstaller,
        path: &Path,
        progress: &mut impl FnMut(DownloadProgress),
    ) -> Result<(), UpdateError> {
        use tokio::io::AsyncWriteExt;

        let mut response = self
            .http
            .get(&installer.url)
            .timeout(DOWNLOAD_TIMEOUT)
            .send()
            .await
            .map_err(|error| UpdateError::Transport(error.to_string()))?;

        if !response.status().is_success() {
            return Err(UpdateError::Status(response.status().as_u16()));
        }

        let mut file = tokio::fs::File::create(path)
            .await
            .map_err(|error| UpdateError::Io(error.to_string()))?;

        let mut hasher = Sha256::new();
        let mut received: u64 = 0;

        while let Some(chunk) = response
            .chunk()
            .await
            .map_err(|error| UpdateError::Transport(error.to_string()))?
        {
            received += chunk.len() as u64;

            // Stop at once rather than writing out whatever a wrong answer
            // happens to be.
            if received > installer.size {
                return Err(UpdateError::Mismatch);
            }

            hasher.update(&chunk);
            file.write_all(&chunk)
                .await
                .map_err(|error| UpdateError::Io(error.to_string()))?;

            progress(DownloadProgress {
                received,
                total: installer.size,
            });
        }

        file.flush()
            .await
            .map_err(|error| UpdateError::Io(error.to_string()))?;
        drop(file);

        if received != installer.size
            || hex::encode(hasher.finalize()) != installer.sha256.to_ascii_lowercase()
        {
            return Err(UpdateError::Mismatch);
        }

        Ok(())
    }
}

/// CRC-32 as zip uses it (IEEE, reflected), a byte at a time.
const CRC32_TABLE: [u32; 256] = {
    let mut table = [0u32; 256];
    let mut index = 0;
    while index < 256 {
        let mut value = index as u32;
        let mut bit = 0;
        while bit < 8 {
            value = if value & 1 == 1 {
                (value >> 1) ^ 0xEDB8_8320
            } else {
                value >> 1
            };
            bit += 1;
        }
        table[index] = value;
        index += 1;
    }
    table
};

fn crc32_update(mut crc: u32, bytes: &[u8]) -> u32 {
    for byte in bytes {
        crc = CRC32_TABLE[((crc ^ u32::from(*byte)) & 0xFF) as usize] ^ (crc >> 8);
    }
    crc
}

fn le16(bytes: &[u8], at: usize) -> u64 {
    u64::from(u16::from_le_bytes([bytes[at], bytes[at + 1]]))
}

fn le32(bytes: &[u8], at: usize) -> u64 {
    u64::from(u32::from_le_bytes([
        bytes[at],
        bytes[at + 1],
        bytes[at + 2],
        bytes[at + 3],
    ]))
}

/// Unpack the one installer a published .zip holds, as `dir/<expected>`.
///
/// This reads exactly the archive `make-manifest.mjs` `storedZip` writes and
/// refuses everything else: one entry, stored (not compressed), not
/// encrypted, no ZIP64, nothing before, between or after the parts, and the
/// entry's name equal to `expected` in both of its headers. The name on disk
/// is `expected`, which the caller derived from the manifest — a name inside
/// the archive is only ever compared, never used as a path, so there is no
/// path for it to traverse. Written to `<expected>.part` and renamed once the
/// CRC-32 matches.
async fn extract_single_installer(
    zip: &Path,
    dir: &Path,
    expected: &str,
) -> Result<PathBuf, UpdateError> {
    use tokio::io::{AsyncReadExt, AsyncSeekExt, AsyncWriteExt};

    const LOCAL: usize = 30;
    const CENTRAL: usize = 46;
    const END: usize = 22;

    if !is_safe_file_name(expected) {
        return Err(UpdateError::Mismatch);
    }

    let io = |error: std::io::Error| UpdateError::Io(error.to_string());
    let name = expected.as_bytes();
    let head_len = LOCAL + name.len();
    let central_len = CENTRAL + name.len();

    let mut file = tokio::fs::File::open(zip).await.map_err(io)?;
    let len = file.metadata().await.map_err(io)?.len();

    // local header + name, the data, central header + name, end record.
    let Some(size) = len.checked_sub((head_len + central_len + END) as u64) else {
        return Err(UpdateError::Archive("it is not a zip file"));
    };
    let data_start = head_len as u64;
    let name_len = name.len() as u64;

    let mut head = vec![0u8; head_len];
    file.read_exact(&mut head).await.map_err(io)?;

    let mut tail = vec![0u8; central_len + END];
    file.seek(std::io::SeekFrom::Start(data_start + size))
        .await
        .map_err(io)?;
    file.read_exact(&mut tail).await.map_err(io)?;
    let (central, end) = tail.split_at(central_len);

    if le32(&head, 0) != 0x0403_4b50
        || le32(central, 0) != 0x0201_4b50
        || le32(end, 0) != 0x0605_4b50
    {
        return Err(UpdateError::Archive("it is not a one-file zip"));
    }

    // One entry, on one disk, with the central directory exactly where a
    // one-file archive has it, and no comment.
    if le16(end, 4) != 0
        || le16(end, 6) != 0
        || le16(end, 8) != 1
        || le16(end, 10) != 1
        || le32(end, 12) != central_len as u64
        || le32(end, 16) != data_start + size
        || le16(end, 20) != 0
    {
        return Err(UpdateError::Archive("it holds more than the installer"));
    }

    // Flags: only "the name is UTF-8" (bit 11) may be set — not encrypted,
    // no data descriptor. Method 0: stored.
    let plain = |flags: u64, method: u64| flags & !0x0800 == 0 && method == 0;
    if !plain(le16(&head, 6), le16(&head, 8)) || !plain(le16(central, 8), le16(central, 10)) {
        return Err(UpdateError::Archive(
            "the installer in it is not stored plainly",
        ));
    }

    let crc = le32(central, 16);
    if le32(&head, 14) != crc
        || le32(&head, 18) != size
        || le32(&head, 22) != size
        || le32(central, 20) != size
        || le32(central, 24) != size
        || le16(&head, 26) != name_len
        || le16(&head, 28) != 0
        || le16(central, 28) != name_len
        || le16(central, 30) != 0
        || le16(central, 32) != 0
        || le32(central, 42) != 0
    {
        return Err(UpdateError::Archive("its contents do not add up"));
    }

    if head[LOCAL..] != *name || central[CENTRAL..] != *name {
        return Err(UpdateError::Archive(
            "it does not hold the expected installer",
        ));
    }

    let target = dir.join(expected);
    let partial = dir.join(format!("{expected}.part"));

    let copied: Result<(), UpdateError> = async {
        file.seek(std::io::SeekFrom::Start(data_start))
            .await
            .map_err(io)?;

        let mut out = tokio::fs::File::create(&partial).await.map_err(io)?;
        let mut buffer = vec![0u8; 1 << 16];
        let mut left = size;
        let mut sum = 0xFFFF_FFFFu32;

        while left > 0 {
            let want = usize::try_from(left).map_or(buffer.len(), |left| left.min(buffer.len()));
            file.read_exact(&mut buffer[..want]).await.map_err(io)?;
            sum = crc32_update(sum, &buffer[..want]);
            out.write_all(&buffer[..want]).await.map_err(io)?;
            left -= want as u64;
        }

        out.flush().await.map_err(io)?;

        if u64::from(sum ^ 0xFFFF_FFFF) != crc {
            return Err(UpdateError::Archive("the installer in it is damaged"));
        }

        Ok(())
    }
    .await;

    if let Err(error) = copied {
        let _ = tokio::fs::remove_file(&partial).await;
        return Err(error);
    }

    let _ = tokio::fs::remove_file(&target).await;
    tokio::fs::rename(&partial, &target).await.map_err(io)?;

    Ok(target)
}

#[cfg(test)]
mod tests {
    use super::*;

    use std::collections::HashMap;
    use std::sync::Arc;

    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    use tokio::net::TcpListener;

    const INSTALLER: &[u8] = b"pretend this is a signed installer";

    fn sha(bytes: &[u8]) -> String {
        hex::encode(Sha256::digest(bytes))
    }

    fn manifest(version: &str) -> ReleaseManifest {
        let file = |platform: &str, arch: &str, kind: &str, name: &str| ReleaseFile {
            platform: platform.into(),
            arch: arch.into(),
            kind: kind.into(),
            file: name.into(),
            build: None,
            size: INSTALLER.len() as u64,
            sha256: sha(INSTALLER),
            signed: Some(true),
        };

        ReleaseManifest {
            product: "remote".into(),
            version: version.into(),
            channel: "production".into(),
            minimum_build: None,
            files: vec![
                file(
                    "windows",
                    "x64",
                    "installer",
                    &format!("Aicountly-Remote-{version}-x64-Setup.exe"),
                ),
                file(
                    "macos",
                    "arm64",
                    "disk-image",
                    &format!("Aicountly-Remote-{version}-arm64.dmg"),
                ),
                file(
                    "macos",
                    "x64",
                    "disk-image",
                    &format!("Aicountly-Remote-{version}-x64.dmg"),
                ),
            ],
        }
    }

    /// What `make-manifest.mjs --build` publishes: every file numbered, and
    /// named with its number.
    fn built(version: &str, build: &str) -> ReleaseManifest {
        let mut m = manifest(version);
        for file in &mut m.files {
            file.file = file
                .file
                .replace(&format!("-{version}-"), &format!("-{version}-b{build}-"));
            file.build = Some(build.into());
        }
        m
    }

    fn manifest_json(version: &str) -> String {
        to_json(&manifest(version))
    }

    /// As the publish workflow writes it, including the fields this does not
    /// read.
    fn to_json(m: &ReleaseManifest) -> String {
        let files: Vec<String> = m
            .files
            .iter()
            .map(|f| {
                let build = f
                    .build
                    .as_ref()
                    .map(|build| format!(r#""build":"{build}","#))
                    .unwrap_or_default();
                format!(
                    r#"{{"platform":"{}","arch":"{}","kind":"{}","label":"x","file":"{}",{build}"size":{},"sha256":"{}","signed":true}}"#,
                    f.platform, f.arch, f.kind, f.file, f.size, f.sha256
                )
            })
            .collect();

        format!(
            r#"{{"product":"remote","version":"{}","channel":"production","generated":"2026-10-29T00:00:00Z","files":[{}]}}"#,
            m.version,
            files.join(",")
        )
    }

    /// A tiny HTTP/1.1 server: path → (status, body). Enough to drive the
    /// real reqwest client through the real code paths.
    async fn serve(routes: HashMap<String, (u16, Vec<u8>)>) -> String {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        let routes = Arc::new(routes);

        tokio::spawn(async move {
            loop {
                let Ok((mut socket, _)) = listener.accept().await else {
                    return;
                };
                let routes = routes.clone();

                tokio::spawn(async move {
                    let mut buffer = vec![0u8; 8192];
                    let mut read = 0;
                    loop {
                        let Ok(n) = socket.read(&mut buffer[read..]).await else {
                            return;
                        };
                        if n == 0 {
                            return;
                        }
                        read += n;
                        if buffer[..read].windows(4).any(|w| w == b"\r\n\r\n") {
                            break;
                        }
                    }

                    let request = String::from_utf8_lossy(&buffer[..read]);
                    let path = request.split_whitespace().nth(1).unwrap_or("/").to_owned();

                    let (status, body) = routes
                        .get(&path)
                        .cloned()
                        .unwrap_or((404, b"not found".to_vec()));

                    let head = format!(
                        "HTTP/1.1 {status} X\r\nContent-Length: {}\r\nContent-Type: application/octet-stream\r\nConnection: close\r\n\r\n",
                        body.len()
                    );
                    let _ = socket.write_all(head.as_bytes()).await;
                    let _ = socket.write_all(&body).await;
                    let _ = socket.shutdown().await;
                });
            }
        });

        format!("http://{address}")
    }

    fn temp_dir(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "aicountly-remote-update-test-{name}-{}",
            uuid_like()
        ));
        let _ = std::fs::remove_dir_all(&dir);
        dir
    }

    fn uuid_like() -> String {
        format!(
            "{}-{:?}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        )
    }

    #[test]
    fn versions_compare_as_semver() {
        assert!(is_newer("1.0.0", "1.0.1"));
        assert!(is_newer("1.0.0", "1.1.0"));
        assert!(is_newer("1.9.0", "1.10.0"), "numeric, not alphabetical");
        assert!(
            is_newer("1.1.0-beta.1", "1.1.0"),
            "a release is newer than its beta"
        );
        assert!(is_newer("1.0.0", "v1.0.1"));

        assert!(
            !is_newer("1.0.0", "1.0.0"),
            "the same version is not an update"
        );
        assert!(!is_newer("1.1.0", "1.0.9"), "an older one is never offered");
        assert!(!is_newer("1.1.0", "1.1.0-beta.1"));
        assert!(!is_newer("1.0.0", "not a version"));
        assert!(!is_newer("1.0.0", ""));
        assert!(!is_newer("garbage", "9.9.9"));
    }

    #[test]
    fn builds_of_one_version_compare_by_number() {
        assert!(is_newer_build(Some("202610300712"), Some("202610301030")));
        assert!(is_newer_build(Some("202612312359"), Some("202701010000")));

        assert!(
            !is_newer_build(Some("202610301030"), Some("202610301030")),
            "the same build is not an update"
        );
        assert!(
            !is_newer_build(Some("202610301030"), Some("202610300712")),
            "an earlier build is never offered"
        );
        assert!(
            !is_newer_build(None, Some("202610301030")),
            "a local build has no number to compare"
        );
        assert!(
            !is_newer_build(Some("202610301030"), None),
            "a manifest from before builds were numbered offers none"
        );
        for junk in [
            "",
            "2026103010301",
            "20261030103x",
            "-20261030103",
            " 2026-10-30 ",
        ] {
            assert!(
                !is_newer_build(Some("202610300712"), Some(junk)),
                "{junk:?} is not a build"
            );
            assert!(!is_newer_build(Some(junk), Some("202610301030")));
        }
    }

    #[test]
    fn a_later_build_of_the_same_version_is_an_update() {
        let info = evaluate(
            &built("1.0.0", "202610301030"),
            "1.0.0",
            Some("202610300712"),
            "windows",
            "x64",
            DOWNLOADS_BASE_URL,
        )
        .unwrap();

        assert_eq!(info.latest_version, "1.0.0");
        assert_eq!(info.latest_build.as_deref(), Some("202610301030"));
        assert_eq!(info.current_build.as_deref(), Some("202610300712"));
        assert_eq!(
            info.installer.unwrap().url,
            "https://downloads.aicountly.com/remote/1.0.0/Aicountly-Remote-1.0.0-b202610301030-x64-Setup.exe"
        );

        for installed in [Some("202610301030"), Some("202610311200"), None] {
            assert_eq!(
                evaluate(
                    &built("1.0.0", "202610301030"),
                    "1.0.0",
                    installed,
                    "windows",
                    "x64",
                    DOWNLOADS_BASE_URL
                ),
                None,
                "installed build {installed:?}: the same build, a later one, or a local build is told nothing"
            );
        }
    }

    #[test]
    fn the_version_outranks_the_build() {
        let info = evaluate(
            &built("1.1.0", "202601010000"),
            "1.0.0",
            Some("202610301030"),
            "macos",
            "arm64",
            DOWNLOADS_BASE_URL,
        )
        .unwrap();
        assert_eq!(info.latest_version, "1.1.0");
        assert_eq!(info.latest_build.as_deref(), Some("202601010000"));

        assert_eq!(
            evaluate(
                &built("1.0.0", "209912312359"),
                "1.1.0",
                Some("202610301030"),
                "macos",
                "arm64",
                DOWNLOADS_BASE_URL
            ),
            None,
            "an older version is never offered, however late its build"
        );
    }

    #[test]
    fn another_architecture_still_learns_of_a_later_build() {
        let info = evaluate(
            &built("1.0.0", "202610301030"),
            "1.0.0",
            Some("202610300712"),
            "windows",
            "arm64",
            DOWNLOADS_BASE_URL,
        )
        .unwrap();

        assert_eq!(info.installer, None);
        assert_eq!(info.latest_build.as_deref(), Some("202610301030"));
    }

    /// `make-manifest.mjs --zip-windows` adds the Windows installer as a
    /// `.zip` for the download page. The installer itself is what this
    /// fetches whenever the release has it, even with the zip listed first;
    /// the zip is fetched (and unpacked) only when it is all there is — and
    /// never on a Mac, or under a name that is not `<stem>-Setup.zip`.
    #[test]
    fn a_zipped_installer_is_fetched_only_when_there_is_no_bare_one() {
        let zipped = |m: &mut ReleaseManifest| {
            let mut zip = m.files[0].clone();
            zip.kind = "zipped-installer".into();
            zip.file = zip.file.replace("-Setup.exe", "-Setup.zip");
            m.files.insert(0, zip);
        };

        let mut both = manifest("1.1.0");
        zipped(&mut both);
        let info = evaluate(&both, "1.0.0", None, "windows", "x64", DOWNLOADS_BASE_URL).unwrap();
        assert_eq!(
            info.installer.unwrap().url,
            "https://downloads.aicountly.com/remote/1.1.0/Aicountly-Remote-1.1.0-x64-Setup.exe"
        );

        let mut only_zip = manifest("1.1.0");
        zipped(&mut only_zip);
        only_zip.files.retain(|file| file.kind != "installer");
        let installer = evaluate(
            &only_zip,
            "1.0.0",
            None,
            "windows",
            "x64",
            DOWNLOADS_BASE_URL,
        )
        .expect("a release with only the zip is still an update")
        .installer
        .expect("and the zip is what is fetched");
        assert_eq!(installer.kind, "zipped-installer");
        assert_eq!(
            installer.url,
            "https://downloads.aicountly.com/remote/1.1.0/Aicountly-Remote-1.1.0-x64-Setup.zip"
        );

        // A zip that is not named as the publisher names one is announced, not fetched.
        let mut odd = only_zip.clone();
        odd.files[0].file = "Aicountly-Remote-1.1.0-x64.zip".into();
        assert_eq!(
            evaluate(&odd, "1.0.0", None, "windows", "x64", DOWNLOADS_BASE_URL)
                .unwrap()
                .installer,
            None
        );

        // Not an installable thing on a Mac at all.
        let mut mac = only_zip.clone();
        mac.files.retain(|file| file.kind == "zipped-installer");
        mac.files[0].platform = "macos".into();
        assert_eq!(
            evaluate(&mac, "1.0.0", None, "macos", "x64", DOWNLOADS_BASE_URL),
            None
        );
    }

    /// The archive `make-manifest.mjs` `storedZip` writes, byte for byte.
    fn stored_zip(name: &str, data: &[u8]) -> Vec<u8> {
        let crc = crc32_update(0xFFFF_FFFF, data) ^ 0xFFFF_FFFF;
        let size = data.len() as u32;
        let name_len = name.len() as u16;

        let mut local = vec![0u8; 30];
        local[0..4].copy_from_slice(&0x0403_4b50u32.to_le_bytes());
        local[4..6].copy_from_slice(&20u16.to_le_bytes());
        local[6..8].copy_from_slice(&0x0800u16.to_le_bytes());
        local[14..18].copy_from_slice(&crc.to_le_bytes());
        local[18..22].copy_from_slice(&size.to_le_bytes());
        local[22..26].copy_from_slice(&size.to_le_bytes());
        local[26..28].copy_from_slice(&name_len.to_le_bytes());

        let mut central = vec![0u8; 46];
        central[0..4].copy_from_slice(&0x0201_4b50u32.to_le_bytes());
        central[4..6].copy_from_slice(&20u16.to_le_bytes());
        central[6..8].copy_from_slice(&20u16.to_le_bytes());
        central[8..10].copy_from_slice(&0x0800u16.to_le_bytes());
        central[16..20].copy_from_slice(&crc.to_le_bytes());
        central[20..24].copy_from_slice(&size.to_le_bytes());
        central[24..28].copy_from_slice(&size.to_le_bytes());
        central[28..30].copy_from_slice(&name_len.to_le_bytes());
        central[38..42].copy_from_slice(&0x20u32.to_le_bytes());

        let central_offset = (30 + name.len() + data.len()) as u32;
        let central_size = (46 + name.len()) as u32;

        let mut end = vec![0u8; 22];
        end[0..4].copy_from_slice(&0x0605_4b50u32.to_le_bytes());
        end[8..10].copy_from_slice(&1u16.to_le_bytes());
        end[10..12].copy_from_slice(&1u16.to_le_bytes());
        end[12..16].copy_from_slice(&central_size.to_le_bytes());
        end[16..20].copy_from_slice(&central_offset.to_le_bytes());

        [
            local,
            name.as_bytes().to_vec(),
            data.to_vec(),
            central,
            name.as_bytes().to_vec(),
            end,
        ]
        .concat()
    }

    #[test]
    fn crc32_is_the_zip_one() {
        assert_eq!(
            crc32_update(0xFFFF_FFFF, b"123456789") ^ 0xFFFF_FFFF,
            0xCBF4_3926
        );
    }

    #[test]
    fn only_a_setup_zip_names_a_file_to_unpack() {
        assert_eq!(
            unzipped_name("Aicountly-Remote-1.1.0-x64-Setup.zip").as_deref(),
            Some("Aicountly-Remote-1.1.0-x64-Setup.exe")
        );
        for name in [
            "Aicountly-Remote-1.1.0-x64.zip",
            "-Setup.zip",
            "Setup.exe",
            "../x-Setup.zip",
            "a/b-Setup.zip",
        ] {
            assert_eq!(unzipped_name(name), None, "{name:?}");
        }
    }

    /// The zip-only release, end to end: fetched, verified as a whole,
    /// unpacked to the one name its own name promises, and the zip removed.
    #[tokio::test]
    async fn a_zipped_installer_is_verified_then_unpacked_to_its_setup_exe() {
        let zip_name = "Aicountly-Remote-1.1.0-x64-Setup.zip";
        let exe_name = "Aicountly-Remote-1.1.0-x64-Setup.exe";
        let zip = stored_zip(exe_name, INSTALLER);

        let base = serve(HashMap::from([(
            format!("/1.1.0/{zip_name}"),
            (200, zip.clone()),
        )]))
        .await;
        let checker = UpdateChecker::with_urls(&format!("{base}/manifest.json"), &base).unwrap();

        let installer = UpdateInstaller {
            file: zip_name.into(),
            url: format!("{base}/1.1.0/{zip_name}"),
            size: zip.len() as u64,
            sha256: sha(&zip),
            kind: "zipped-installer".into(),
            signed: false,
        };

        let dir = temp_dir("zip");
        let mut seen = Vec::new();
        let path = checker
            .fetch(&installer, &dir, |progress| seen.push(progress))
            .await
            .unwrap();

        assert_eq!(path, dir.join(exe_name));
        assert_eq!(std::fs::read(&path).unwrap(), INSTALLER);
        assert!(!dir.join(zip_name).exists(), "the zip is not left behind");
        assert!(!dir.join(format!("{exe_name}.part")).exists());
        assert_eq!(
            seen.last(),
            Some(&DownloadProgress {
                received: zip.len() as u64,
                total: zip.len() as u64
            })
        );

        let _ = std::fs::remove_dir_all(&dir);
    }

    /// Anything but the publisher's own one-file archive is refused, and
    /// nothing is written under a name the archive chose.
    #[tokio::test]
    async fn a_zip_that_is_not_the_one_expected_installer_is_refused() {
        let expected = "Aicountly-Remote-1.1.0-x64-Setup.exe";
        let good = stored_zip(expected, INSTALLER);

        let mut damaged = good.clone();
        damaged[30 + expected.len()] ^= 0xFF;

        let mut compressed = good.clone();
        compressed[8] = 8;

        let mut encrypted = good.clone();
        encrypted[6] |= 1;

        let mut two_entries = good.clone();
        let end = two_entries.len() - 22;
        two_entries[end + 10] = 2;

        let mut trailing = good.clone();
        trailing.extend_from_slice(b"more");

        let cases: Vec<(&str, Vec<u8>)> = vec![
            ("another name", stored_zip("evil.exe", INSTALLER)),
            (
                "a path",
                stored_zip("../../Aicountly-Remote-1.1.0-x64-Setup.exe", INSTALLER),
            ),
            ("damaged", damaged),
            ("compressed", compressed),
            ("encrypted", encrypted),
            ("two entries", two_entries),
            ("trailing bytes", trailing),
            ("not a zip", b"MZ this is not a zip".to_vec()),
            ("empty", Vec::new()),
        ];

        for (what, bytes) in cases {
            let dir = temp_dir("badzip");
            std::fs::create_dir_all(&dir).unwrap();
            let zip = dir.join("x-Setup.zip");
            std::fs::write(&zip, &bytes).unwrap();

            let result = extract_single_installer(&zip, &dir, expected).await;

            assert!(
                matches!(result, Err(UpdateError::Archive(_))),
                "{what}: got {result:?}"
            );
            let left: Vec<_> = std::fs::read_dir(&dir)
                .unwrap()
                .map(|entry| entry.unwrap().file_name())
                .collect();
            assert_eq!(
                left,
                vec![std::ffi::OsString::from("x-Setup.zip")],
                "{what}"
            );
            assert!(!dir.parent().unwrap().join(expected).exists(), "{what}");

            let _ = std::fs::remove_dir_all(&dir);
        }

        // And the good one, for contrast.
        let dir = temp_dir("goodzip");
        std::fs::create_dir_all(&dir).unwrap();
        let zip = dir.join("x-Setup.zip");
        std::fs::write(&zip, &good).unwrap();
        let path = extract_single_installer(&zip, &dir, expected)
            .await
            .unwrap();
        assert_eq!(std::fs::read(path).unwrap(), INSTALLER);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn a_newer_release_offers_this_platforms_own_installer() {
        let windows = evaluate(
            &manifest("1.1.0"),
            "1.0.0",
            None,
            "windows",
            "x64",
            DOWNLOADS_BASE_URL,
        )
        .unwrap();
        let installer = windows.installer.unwrap();
        assert_eq!(windows.latest_version, "1.1.0");
        assert_eq!(windows.current_version, "1.0.0");
        assert_eq!(
            installer.url,
            "https://downloads.aicountly.com/remote/1.1.0/Aicountly-Remote-1.1.0-x64-Setup.exe"
        );

        let mac = evaluate(
            &manifest("1.1.0"),
            "1.0.0",
            None,
            "macos",
            "arm64",
            DOWNLOADS_BASE_URL,
        )
        .unwrap();
        assert_eq!(
            mac.installer.unwrap().url,
            "https://downloads.aicountly.com/remote/1.1.0/Aicountly-Remote-1.1.0-arm64.dmg"
        );

        let intel = evaluate(
            &manifest("1.1.0"),
            "1.0.0",
            None,
            "macos",
            "x64",
            DOWNLOADS_BASE_URL,
        )
        .unwrap();
        assert_eq!(
            intel.installer.unwrap().file,
            "Aicountly-Remote-1.1.0-x64.dmg"
        );
    }

    #[test]
    fn an_up_to_date_installation_is_told_nothing() {
        assert_eq!(
            evaluate(
                &manifest("1.0.0"),
                "1.0.0",
                None,
                "windows",
                "x64",
                DOWNLOADS_BASE_URL
            ),
            None
        );
        assert_eq!(
            evaluate(
                &manifest("0.9.0"),
                "1.0.0",
                None,
                "windows",
                "x64",
                DOWNLOADS_BASE_URL
            ),
            None
        );
    }

    #[test]
    fn a_release_with_no_build_for_this_platform_is_not_an_update_for_it() {
        let mut windows_only = manifest("1.1.0");
        windows_only.files.retain(|file| file.platform == "windows");

        assert_eq!(
            evaluate(
                &windows_only,
                "1.0.0",
                None,
                "macos",
                "arm64",
                DOWNLOADS_BASE_URL
            ),
            None
        );
        assert!(evaluate(
            &windows_only,
            "1.0.0",
            None,
            "windows",
            "x64",
            DOWNLOADS_BASE_URL
        )
        .is_some());
    }

    #[test]
    fn another_architecture_is_an_update_with_only_the_download_page() {
        let info = evaluate(
            &manifest("1.1.0"),
            "1.0.0",
            None,
            "windows",
            "arm64",
            DOWNLOADS_BASE_URL,
        )
        .unwrap();

        assert_eq!(info.installer, None);
        assert_eq!(info.download_page_url, DOWNLOAD_PAGE_URL);
    }

    #[test]
    fn a_sandbox_or_foreign_manifest_is_ignored() {
        let mut sandbox = manifest("9.0.0");
        sandbox.channel = "sandbox".into();
        assert_eq!(
            evaluate(
                &sandbox,
                "1.0.0",
                None,
                "windows",
                "x64",
                DOWNLOADS_BASE_URL
            ),
            None
        );

        let mut connect = manifest("9.0.0");
        connect.product = "connect".into();
        assert_eq!(
            evaluate(
                &connect,
                "1.0.0",
                None,
                "windows",
                "x64",
                DOWNLOADS_BASE_URL
            ),
            None
        );
    }

    #[test]
    fn a_file_name_that_could_escape_its_directory_is_never_fetched() {
        for name in [
            "../evil.exe",
            "a/b.exe",
            "a\\b.exe",
            ".hidden",
            "",
            "x?y.exe",
            "x y.exe",
        ] {
            let mut m = manifest("1.1.0");
            m.files[0].file = name.into();

            let info = evaluate(&m, "1.0.0", None, "windows", "x64", DOWNLOADS_BASE_URL).unwrap();
            assert_eq!(
                info.installer, None,
                "{name:?} must not be offered as an installer"
            );
        }
    }

    #[tokio::test]
    async fn the_whole_flow_check_then_download_then_verify() {
        let name = "Aicountly-Remote-1.1.0-x64-Setup.exe";
        let base = serve(HashMap::from([
            (
                "/manifest.json".to_owned(),
                (200, manifest_json("1.1.0").into_bytes()),
            ),
            (format!("/1.1.0/{name}"), (200, INSTALLER.to_vec())),
        ]))
        .await;

        let checker = UpdateChecker::with_urls(&format!("{base}/manifest.json"), &base).unwrap();

        let info = checker
            .check("1.0.0", None, "windows", "x64")
            .await
            .unwrap()
            .unwrap();
        let installer = info.installer.unwrap();
        assert_eq!(installer.url, format!("{base}/1.1.0/{name}"));

        let dir = temp_dir("flow");
        let path = checker.download(&installer, &dir).await.unwrap();

        assert_eq!(path, dir.join(name));
        assert_eq!(std::fs::read(&path).unwrap(), INSTALLER);
        assert!(!dir.join(format!("{name}.part")).exists());

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn a_later_build_is_fetched_from_its_own_name() {
        let release = built("1.0.0", "202610301030");
        let name = "Aicountly-Remote-1.0.0-b202610301030-x64-Setup.exe";
        let base = serve(HashMap::from([
            (
                "/manifest.json".to_owned(),
                (200, to_json(&release).into_bytes()),
            ),
            (format!("/1.0.0/{name}"), (200, INSTALLER.to_vec())),
        ]))
        .await;

        let checker = UpdateChecker::with_urls(&format!("{base}/manifest.json"), &base).unwrap();

        let info = checker
            .check("1.0.0", Some("202610300712"), "windows", "x64")
            .await
            .unwrap()
            .unwrap();
        assert_eq!(info.latest_build.as_deref(), Some("202610301030"));

        let dir = temp_dir("build");
        let path = checker
            .download(&info.installer.unwrap(), &dir)
            .await
            .unwrap();
        assert_eq!(path, dir.join(name));

        assert_eq!(
            checker
                .check("1.0.0", Some("202610301030"), "windows", "x64")
                .await
                .unwrap(),
            None,
            "once installed, the same build is not offered again"
        );

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn an_up_to_date_check_against_the_server_is_none() {
        let base = serve(HashMap::from([(
            "/manifest.json".to_owned(),
            (200, manifest_json("1.0.0").into_bytes()),
        )]))
        .await;

        let checker = UpdateChecker::with_urls(&format!("{base}/manifest.json"), &base).unwrap();

        assert_eq!(
            checker
                .check("1.0.0", None, "windows", "x64")
                .await
                .unwrap(),
            None
        );
    }

    #[tokio::test]
    async fn a_tampered_or_truncated_download_is_refused_and_removed() {
        let name = "Aicountly-Remote-1.1.0-x64-Setup.exe";

        for body in [
            b"pretend this is a TAMPERED installer".to_vec(),
            INSTALLER[..10].to_vec(),
            [INSTALLER, b"and more"].concat(),
        ] {
            let base = serve(HashMap::from([(format!("/1.1.0/{name}"), (200, body))])).await;
            let checker =
                UpdateChecker::with_urls(&format!("{base}/manifest.json"), &base).unwrap();

            let installer = UpdateInstaller {
                file: name.into(),
                url: format!("{base}/1.1.0/{name}"),
                size: INSTALLER.len() as u64,
                sha256: sha(INSTALLER),
                kind: "installer".into(),
                signed: true,
            };

            let dir = temp_dir("tampered");
            let error = checker.download(&installer, &dir).await.unwrap_err();

            assert!(matches!(error, UpdateError::Mismatch), "got {error:?}");
            assert!(
                !dir.join(name).exists(),
                "an unverified file must not be left under the installer's name"
            );
            assert!(!dir.join(format!("{name}.part")).exists());

            let _ = std::fs::remove_dir_all(&dir);
        }
    }

    #[tokio::test]
    async fn an_unreachable_or_broken_feed_is_an_error_not_a_prompt() {
        // Nothing listening.
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        drop(listener);

        let checker =
            UpdateChecker::with_urls(&format!("http://{address}/manifest.json"), "http://x")
                .unwrap();
        assert!(matches!(
            checker.check("1.0.0", None, "windows", "x64").await,
            Err(UpdateError::Transport(_))
        ));

        let base = serve(HashMap::from([
            (
                "/manifest.json".to_owned(),
                (200, b"<html>not json</html>".to_vec()),
            ),
            ("/missing.json".to_owned(), (503, b"down".to_vec())),
        ]))
        .await;

        let broken = UpdateChecker::with_urls(&format!("{base}/manifest.json"), &base).unwrap();
        assert!(matches!(
            broken.check("1.0.0", None, "windows", "x64").await,
            Err(UpdateError::Manifest(_))
        ));

        let down = UpdateChecker::with_urls(&format!("{base}/missing.json"), &base).unwrap();
        assert!(matches!(
            down.check("1.0.0", None, "windows", "x64").await,
            Err(UpdateError::Status(503))
        ));
    }

    #[test]
    fn the_published_feed_is_https_on_the_downloads_host() {
        assert!(UPDATE_MANIFEST_URL.starts_with("https://downloads.aicountly.com/"));
        assert!(DOWNLOADS_BASE_URL.starts_with("https://downloads.aicountly.com/"));
        assert!(DOWNLOAD_PAGE_URL.starts_with("https://aicountly.com/"));
    }
    /// A build the publisher knows is unsigned IS offered for installation, marked unsigned.
    ///
    /// This asserted the opposite until 12 Dec 2026: an unsigned build was announced and
    /// the person sent to the download page. Every published beta is unsigned, so every
    /// update meant downloading, unzipping and running Setup by hand — the same file, from
    /// the same host, over the same HTTPS. The owner asked for it to be installed in the
    /// application instead. What is kept is the honesty: `signed` reaches the window, which
    /// says beside the button that the build is not code-signed and the operating system
    /// will ask to confirm. The size and SHA-256 check, the host pinning and the file-name
    /// rule apply to an unsigned build exactly as to a signed one.
    #[test]
    fn an_unsigned_build_is_offered_and_marked_unsigned() {
        let mut m = manifest("1.1.0");
        for file in &mut m.files {
            file.signed = Some(false);
        }
        let unsigned = evaluate(&m, "1.0.0", None, "windows", "x64", DOWNLOADS_BASE_URL)
            .expect("the update is announced");
        assert!(
            !unsigned.required,
            "unsigned or not, only a minimum build forces it"
        );
        assert_eq!(unsigned.download_page_url, DOWNLOAD_PAGE_URL);
        let installer = unsigned
            .installer
            .expect("an unsigned build is installed in the application too");
        assert!(!installer.signed, "and the window is told it is unsigned");
        assert_eq!(installer.kind, "installer");
        assert_eq!(
            installer.url,
            "https://downloads.aicountly.com/remote/1.1.0/Aicountly-Remote-1.1.0-x64-Setup.exe",
            "from the fixed downloads host, under the manifest's name"
        );
        assert_eq!(installer.sha256, sha(INSTALLER));

        let mac = evaluate(&m, "1.0.0", None, "macos", "arm64", DOWNLOADS_BASE_URL)
            .and_then(|info| info.installer)
            .expect("the same for a Mac disk image");
        assert!(!mac.signed);
        assert_eq!(mac.kind, "disk-image");

        // Absent is offered, as it always was, and described as unsigned: only a manifest
        // that says `true` is believed, because nothing on this machine can tell.
        for file in &mut m.files {
            file.signed = None;
        }
        let unknown = evaluate(&m, "1.0.0", None, "windows", "x64", DOWNLOADS_BASE_URL)
            .and_then(|info| info.installer)
            .expect("an older manifest without the field still offers its installer");
        assert!(!unknown.signed);

        for file in &mut m.files {
            file.signed = Some(true);
        }
        let signed = evaluate(&m, "1.0.0", None, "windows", "x64", DOWNLOADS_BASE_URL)
            .and_then(|info| info.installer)
            .expect("a signed build is offered");
        assert!(signed.signed);
    }

    /// An unsigned build gets no easier a ride through verification.
    #[tokio::test]
    async fn an_unsigned_download_is_still_checked_against_the_manifest() {
        let name = "Aicountly-Remote-1.1.0-x64-Setup.exe";
        let base = serve(HashMap::from([(
            format!("/1.1.0/{name}"),
            (200, b"pretend this is a TAMPERED installer".to_vec()),
        )]))
        .await;
        let checker = UpdateChecker::with_urls(&format!("{base}/manifest.json"), &base).unwrap();

        let installer = UpdateInstaller {
            file: name.into(),
            url: format!("{base}/1.1.0/{name}"),
            size: INSTALLER.len() as u64,
            sha256: sha(INSTALLER),
            kind: "installer".into(),
            signed: false,
        };

        let dir = temp_dir("unsigned");
        let error = checker.fetch(&installer, &dir, |_| {}).await.unwrap_err();
        assert!(matches!(error, UpdateError::Mismatch), "got {error:?}");
        assert!(!dir.join(name).exists());

        let _ = std::fs::remove_dir_all(&dir);
    }

    /// A publisher's minimum build makes the update required for older builds only, and only
    /// where the update this platform would get meets it.
    #[test]
    fn a_minimum_build_makes_the_update_required_for_older_builds() {
        let mut m = built("1.0.0", "202612091200");

        let optional = evaluate(
            &m,
            "1.0.0",
            Some("202612061640"),
            "windows",
            "x64",
            DOWNLOADS_BASE_URL,
        )
        .expect("a later build is an update");
        assert!(!optional.required, "no minimum: updating stays a choice");

        m.minimum_build = Some("202612091200".into());
        let required = evaluate(
            &m,
            "1.0.0",
            Some("202612061640"),
            "windows",
            "x64",
            DOWNLOADS_BASE_URL,
        )
        .expect("a later build is an update");
        assert!(required.required, "older than the minimum: required");

        // At or above the minimum there is nothing newer to install, so nothing to require.
        assert!(evaluate(
            &m,
            "1.0.0",
            Some("202612091200"),
            "windows",
            "x64",
            DOWNLOADS_BASE_URL
        )
        .is_none());

        // A minimum newer than anything this platform has published cannot be required of it.
        m.minimum_build = Some("202612150000".into());
        let unreachable = evaluate(
            &m,
            "1.0.0",
            Some("202612061640"),
            "windows",
            "x64",
            DOWNLOADS_BASE_URL,
        )
        .expect("still an update");
        assert!(
            !unreachable.required,
            "the newest build does not meet the minimum"
        );

        // Not a build number: ignored.
        m.minimum_build = Some("soon".into());
        assert!(
            !evaluate(
                &m,
                "1.0.0",
                Some("202612061640"),
                "windows",
                "x64",
                DOWNLOADS_BASE_URL
            )
            .unwrap()
            .required
        );

        // A development build without a number is never forced.
        m.minimum_build = Some("202612091200".into());
        assert!(
            evaluate(&m, "1.0.0", None, "windows", "x64", DOWNLOADS_BASE_URL)
                .is_none_or(|info| !info.required)
        );
    }
}
