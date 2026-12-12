//! Which machine this is, for the server to recognise it after a reinstall.
//!
//! Removing AICountly Remote removes the device key, so installing it again
//! used to enrol the same PC as a new computer with a new Remote ID. The
//! server now looks for the owner's earlier row for this machine first, and
//! what it looks for is the value made here.
//!
//! The operating system's own identifier for the installation — Windows
//! `MachineGuid`, macOS `IOPlatformUUID`, Linux `/etc/machine-id` — never
//! leaves this computer. What is sent is a SHA-256 of it under a fixed label,
//! so it means nothing to anybody else and cannot be turned back into the
//! identifier. It is a hint, not a credential: the server matches it only
//! among the computers of the person signing in.

use sha2::{Digest, Sha256};

/// Changes only if the meaning of the value changes; old rows then simply stop matching.
const LABEL: &str = "aicountly-remote-machine-v1:";

/// 64 hex characters, or `None` when the system will not say which machine it is.
#[must_use]
pub fn machine_id() -> Option<String> {
    system_identifier().and_then(|identifier| derive(&identifier))
}

/// The value sent for a system identifier, or `None` for one that identifies nothing.
#[must_use]
pub fn derive(identifier: &str) -> Option<String> {
    let identifier = identifier.trim().to_ascii_lowercase();

    // An empty or all-zero identifier is what a broken image reports, and it is
    // the same on every such machine.
    let meaningful = identifier
        .chars()
        .any(|character| character.is_ascii_alphanumeric() && character != '0');
    if identifier.len() < 8 || !meaningful {
        return None;
    }

    let mut hasher = Sha256::new();
    hasher.update(LABEL.as_bytes());
    hasher.update(identifier.as_bytes());

    Some(hex::encode(hasher.finalize()))
}

#[cfg(windows)]
fn system_identifier() -> Option<String> {
    use windows::core::w;
    use windows::Win32::System::Registry::{
        RegGetValueW, HKEY_LOCAL_MACHINE, RRF_RT_REG_SZ, RRF_SUBKEY_WOW6464KEY,
    };

    let mut buffer = [0u16; 128];
    let mut size = u32::try_from(std::mem::size_of_val(&buffer)).ok()?;

    // SAFETY: `buffer` is valid for `size` bytes for the whole call, and the
    // key and value names are constant, NUL-terminated wide strings.
    let status = unsafe {
        RegGetValueW(
            HKEY_LOCAL_MACHINE,
            w!("SOFTWARE\\Microsoft\\Cryptography"),
            w!("MachineGuid"),
            RRF_RT_REG_SZ | RRF_SUBKEY_WOW6464KEY,
            None,
            Some(buffer.as_mut_ptr().cast()),
            Some(&mut size),
        )
    };
    if status.is_err() {
        return None;
    }

    let length = buffer
        .iter()
        .position(|&unit| unit == 0)
        .unwrap_or(buffer.len());

    String::from_utf16(&buffer[..length]).ok()
}

#[cfg(target_os = "macos")]
fn system_identifier() -> Option<String> {
    let output = std::process::Command::new("/usr/sbin/ioreg")
        .args(["-rd1", "-c", "IOPlatformExpertDevice"])
        .output()
        .ok()?;

    platform_uuid(&String::from_utf8_lossy(&output.stdout))
}

#[cfg(all(unix, not(target_os = "macos")))]
fn system_identifier() -> Option<String> {
    std::fs::read_to_string("/etc/machine-id")
        .or_else(|_| std::fs::read_to_string("/var/lib/dbus/machine-id"))
        .ok()
}

/// `"IOPlatformUUID" = "…"` out of what `ioreg` prints.
#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
fn platform_uuid(listing: &str) -> Option<String> {
    listing
        .lines()
        .find(|line| line.contains("\"IOPlatformUUID\""))
        .and_then(|line| line.split('"').nth(3))
        .map(str::to_owned)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_same_machine_always_gives_the_same_value() {
        let one = derive("4C4C4544-0042-3510-8056-B7C04F4A3532").unwrap();
        let again = derive("  4c4c4544-0042-3510-8056-b7c04f4a3532\n").unwrap();

        assert_eq!(one, again, "case and surrounding space do not matter");
        assert_eq!(one.len(), 64);
        assert!(one
            .chars()
            .all(|c| c.is_ascii_hexdigit() && !c.is_ascii_uppercase()));
        assert!(
            !one.contains("4c4c4544"),
            "the identifier itself is never sent"
        );
    }

    #[test]
    fn different_machines_give_different_values() {
        assert_ne!(
            derive("4c4c4544-0042-3510-8056-b7c04f4a3532"),
            derive("4c4c4544-0042-3510-8056-b7c04f4a3533")
        );
    }

    #[test]
    fn an_identifier_that_identifies_nothing_is_not_sent() {
        for empty in ["", "   ", "0000", "00000000-0000-0000-0000-000000000000"] {
            assert_eq!(derive(empty), None, "{empty:?}");
        }
    }

    #[test]
    fn the_mac_identifier_is_read_out_of_the_listing() {
        let listing = "    | {\n      \"IOPlatformSerialNumber\" = \"C02XXXX\"\n      \"IOPlatformUUID\" = \"564D8E2F-1C5B-4E0C-9E2B-1A2B3C4D5E6F\"\n    }";

        assert_eq!(
            platform_uuid(listing).as_deref(),
            Some("564D8E2F-1C5B-4E0C-9E2B-1A2B3C4D5E6F")
        );
        assert_eq!(platform_uuid("nothing here"), None);
    }

    #[test]
    fn this_machine_says_which_it_is() {
        // Every supported system keeps one; a build machine without it would
        // enrol as before, which is the fallback, not a failure.
        if let Some(value) = machine_id() {
            assert_eq!(value.len(), 64);
            assert_eq!(
                machine_id(),
                Some(value),
                "stable from one call to the next"
            );
        }
    }
}
