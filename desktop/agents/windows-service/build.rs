//! Link the Visual C++ runtime into the service statically.
//!
//! By default an MSVC Rust binary imports `VCRUNTIME140.dll`, which a clean
//! Windows installation does not have: it arrives with the Visual C++
//! Redistributable, and many machines never install it. The service then
//! cannot even start — `AicountlyRemoteService.exe --install` exits with
//! 0xC0000135 (STATUS_DLL_NOT_FOUND) — and because the installer treats a
//! failed registration as non-fatal, the product installs with no service at
//! all. Found on 2026-12-06 in a clean Windows Sandbox, for the current build
//! and the previous release alike.
//!
//! The tray application never had the problem: `tauri build` links it this
//! way (its `STATIC_VCRUNTIME`). This is the same technique, so both binaries
//! depend only on the Universal CRT, which is part of Windows 10 and later.
//!
//! Adapted from tauri-build's `static_vcruntime.rs`, itself taken from
//! <https://github.com/ChrisDenton/static_vcruntime> (MIT / Apache-2.0).

use std::{env, fs, io::Write, path::Path};

fn main() {
    println!("cargo:rerun-if-changed=build.rs");

    let msvc = env::var("CARGO_CFG_TARGET_ENV").as_deref() == Ok("msvc");
    let crt_static = env::var("CARGO_CFG_TARGET_FEATURE")
        .map(|f| f.split(',').any(|x| x == "crt-static"))
        .unwrap_or(false);
    if !msvc || crt_static {
        return;
    }

    override_msvcrt_lib();

    // Disable the dynamic and debug runtimes Rust or the linker would pick...
    for lib in [
        "libvcruntimed.lib",
        "vcruntime.lib",
        "vcruntimed.lib",
        "libcmtd.lib",
        "msvcrt.lib",
        "msvcrtd.lib",
        "libucrt.lib",
        "libucrtd.lib",
    ] {
        println!("cargo:rustc-link-arg=/NODEFAULTLIB:{lib}");
    }
    // ...and ask for the static C++ runtime with the system Universal CRT.
    for lib in ["libcmt.lib", "libvcruntime.lib", "ucrt.lib"] {
        println!("cargo:rustc-link-arg=/DEFAULTLIB:{lib}");
    }
}

/// Rust hard-codes `msvcrt.lib`; shadow it with an (almost) empty library.
fn override_msvcrt_lib() {
    let machine: &[u8] = match env::var("CARGO_CFG_TARGET_ARCH").as_deref() {
        Ok("x86_64") => &[0x64, 0x86],
        Ok("x86") => &[0x4C, 0x01],
        _ => return,
    };
    let bytes: &[u8] = &[
        1, 0, 94, 3, 96, 98, 60, 0, 0, 0, 1, 0, 0, 0, 0, 0, 132, 1, 46, 100, 114, 101, 99, 116,
        118, 101, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 60, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0,
        0, 0, 10, 16, 0, 46, 100, 114, 101, 99, 116, 118, 101, 0, 0, 0, 0, 1, 0, 0, 0, 3, 0, 4, 0,
        0, 0,
    ];

    let out_dir = env::var("OUT_DIR").expect("OUT_DIR is set for build scripts");
    let path = Path::new(&out_dir).join("msvcrt.lib");
    if let Ok(mut f) = fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(path)
    {
        f.write_all(machine).expect("write msvcrt.lib");
        f.write_all(bytes).expect("write msvcrt.lib");
    }
    // `/LIBPATH`, not `cargo:rustc-link-search`: Cargo hands a library
    // crate's search paths on to every crate that depends on it, so the
    // desktop application (which uses this crate's library) found this empty
    // `msvcrt.lib` too, without the runtime the link arguments above put in
    // its place — and its debug and test builds failed to link with
    // "unresolved external symbol __CxxFrameHandler3". Link arguments stay
    // with this package.
    println!("cargo:rustc-link-arg=/LIBPATH:{out_dir}");
}
