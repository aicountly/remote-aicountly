# Icons

The real AICountly Remote application icon, not a placeholder.

These files are the Remote brand assets published in Console (Settings → Brand Assets → Remote),
downloaded as they are from `https://console.aicountly.org/api/brand-assets/remote/<slot>`:

| Slot | File here |
|---|---|
| `windows-ico` | `icon.ico` (16 to 256 px) |
| `windows-256` | `128x128@2x.png`; resampled to `128x128.png`, `32x32.png` and `tray.png` |
| `macos-icns` | `icon.icns` |
| `macos-1024` | `source.png`; its tile, cropped, is the in-app mark `remote-logo.webp` (desktop and web) |

When the logo changes in Console, download the slots again rather than redrawing or resizing by hand.
The app colours in `src/styles/tokens.css` follow the mark: indigo `#343fb8`, orange accent `#fea604`.

| File | Used by |
|---|---|
| `icon.ico` | the installer, the executable, the Windows taskbar |
| `icon.icns` | the macOS app bundle and disk image |
| `32x32.png`, `128x128.png`, `128x128@2x.png` | the Tauri bundle |
| `tray.png` | the system tray. A copy of `32x32.png` — the README this replaced put the tray between 16 and 32px, and 32 is what Tauri's own generator produces at that end of the range. |
