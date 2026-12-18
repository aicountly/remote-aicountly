# AICountly Remote desktop app: releases

One entry per released version, newest first. This file is part of releasing, not an afterthought.

## The rule (enforced, not advisory)

1. **Every release has a new version number.** Raise it in all three places, which must agree:
   `desktop/Cargo.toml` (`[workspace.package] version`), `desktop/package.json` and
   `desktop/src-tauri/tauri.conf.json`. Use `major.minor.patch`: patch for fixes, minor for new
   features, major for a new generation of the product.
2. **Every release has an entry here**, headed `## <version>`, with two sections that each say
   something real: `### What's new` (what a person can now do) and `### What changed` (what behaves
   differently, fixes, and anything a person or support needs to know). Placeholders such as "TODO"
   do not count.
3. **A release that breaks either rule is blocked automatically**:
   - `desktop/scripts/release-gate.mjs` in `desktop/scripts/windows/release-local.ps1` (the Windows
     build on the release PC) checks both. It reads the published versions from Dev Lab (the S0
     publisher's receipts, collected by `desktop/scripts/devlab-published.ps1`).
   - The macOS build (`.github/workflows/desktop-macos-dmgs.yml`, GitHub, build only) checks the
     notes; it cannot reach Dev Lab.
   - The S0 publisher (`scripts/ops/s0/remote-downloads-v1/publish.py`) refuses any version that is
     not higher than every version ever published, at staging and again at publish time.

   The version must be higher than every version already published: never the same version again,
   not even a rebuild with a new build number or a signed build after an unsigned one, because the
   installed app compares versions only. Windows and macOS of one version are built from one commit
   and published together, in one manifest.

The build number (`yyyyMMddHHmm`, the commit's time in UTC) still identifies the exact build and is
shown beside the version in the app. It is no longer what tells releases apart.

## 2.3.0

### What's new
- Connection check: a new page (Connection check, in the sidebar) tests how well this computer reaches AICOUNTLY Remote's relays in Mumbai and Greater Noida: round trip, jitter, packet loss and speed for each, a grade, and which one your sessions will use. Your last results are kept, so support can compare before and after.
- Live call quality during a session: an indicator shows the connection right now (round trip, packet loss, frame rate, speed), whether it goes direct or through a relay, and through which one.
- Two-step verification is recommended where it matters: Settings and the Computers page suggest turning it on, with one click to the setting.

### What changed
- Two-step verification is now optional everywhere, unattended access included. Switching unattended access on, asking somebody for it, accepting a request and connecting to a computer with nobody at it no longer need it. If you have turned it on, you are still asked for your code for those, as before.
- The Settings text for two-step verification says it is optional and recommended, and what it adds.
- Fixed: the account menu (top right) could show "?" and "Your account details could not be loaded" for as long as the app stayed open. The app asked for your details once, just as it opened and before it had finished connecting, and did not ask again. It now asks again until it has them: when the connection comes up, a few seconds apart after a failure, and when you open the menu.

## 2.2.1

### What's new
- Unattended access shows its new setting straight away. After you switch it on (or off) on the Computers page, the Unattended access screen says so as soon as you open it, instead of up to a minute later.

### What changed
- Fixed: after switching unattended access on and moving to another page, the Unattended access screen still said OFF until the app's next check with AICOUNTLY Remote, up to a minute later. Unattended access had been on the whole time. The app now checks again when you leave a web page inside it and when you open Unattended access. Switching it on or off on remote.aicountly.com, from any computer, also tells this computer at once, which works with older versions of the app as well.

## 2.2.0

### What's new
- Support is now for AICOUNTLY customer care: "Get a code" makes a code that only AICOUNTLY customer care can use, from flow.aicountly.org, and "Join AICOUNTLY customer care" (formerly "Help someone") joins a code customer care gives you to see their screen. To connect to anybody else, use their Remote ID, your Contacts or Favourites.
- Session history: an info icon on every session opens its security details: every IP address involved (yours, the other person's, each computer's) with whose it is, and the session's timeline (asked, accepted, control allowed, ended, and by whom), to the second.
- Two-step verification can be turned off, or on, from Settings → Two-step verification, which also shows your recovery codes.
- On a Mac, the Screen Recording notice has a "Quit and reopen now" button: macOS only applies that permission after the app restarts, and closing the window does not quit it.

### What changed
- Two-step verification is now asked for only for unattended access: asking for it, accepting it, switching it on and connecting with it. Signing in, Contacts, My devices, Support and ordinary requests no longer ask for the code.
- My devices, Favourites and Contacts now refresh by themselves: when you come back to the window, and every 30 seconds while it is open. A computer no longer shows "Offline" while it is online.
- A computer that is in a session now keeps telling AICountly Remote it is online, and a Mac no longer slows the app down while its window is closed (App Nap is off), so it stays "Online" for your other computers and contacts.
- On a Mac, the Accessibility and Screen Recording notices now disappear as soon as you allow the app in System Settings, without pressing anything.
## 2.1.0

### What's new
- Unattended access for somebody else, without any password. They enter the Remote ID under Connect and press "Ask for unattended access"; the computer's owner accepts, with a code from the authenticator app; and for 90 days that person can connect when nobody is there. After 90 days they ask again in the same way.
- The Unattended access page and its entry in the sidebar show when somebody is waiting for an answer, and how many people can connect. "See who" opens their names, with Accept, Decline and End access.
- Both sides can end it at any time: the owner there, and the other person from the Connect page.

### What changed
- The access belongs to one person on the computer they asked from, and needs their own two-step verification each time. Turning unattended access off ends everybody's; turning it on again does not bring it back.
- Recovery codes for two-step verification: "Download" now says where the file was saved, the codes can be reset from the same screen, and the page says "On" as soon as two-step verification is on.

## 2.0.0

### What's new
- Your account in the top right of every page: photo or initials and your name, and behind it your registered e-mail, masked mobile, Cust ID, a "Manage profile" button that opens your profile in Manage in the browser, and Sign out.
- Contacts: click a contact to open its card; edit it there and the change is saved in the AICountly Contacts app; merge duplicate contacts; save one of a contact's computers as a favourite with your own name for it; remove old offline computers from a contact's list (and put them back).
- A favourite can be named when it is saved from "Connect to a computer".
- Connecting by Remote ID now asks how you get in: send a request for the person there to accept, or enter the temporary password shown on their computer. Before, the request was sent at once and the password was never asked for.
- "Connect again" when a session ends, to reach the same computer without retyping its Remote ID.
- Session history shows how each session ended, the details when it ended because of a fault, and the IP addresses involved.

### What changed
- The version number now goes up with every release and is shown with its build number in the app (it had stayed at 1.0.0 for every earlier release).
- Sign out moved from the top bar into the account menu. It still signs out of this app only; the computer stays registered.
- The Contacts page says "AICountly" instead of "AICOUNTLY".
- Your name, masked mobile and photo in the account menu are refreshed when you use Remote on the web; until then the menu shows what the server already has, with initials in place of a photo.

## 1.0.0

Every release before 2.0.0 carried this version and differed only by build number.

### What's new
- Build 202612120506: the left menu in navy to royal blue with an amber mark on the current page, and Support and Settings under "Workspace tools".
- Build 202612120350: Contacts, one Remote ID per computer, the workspace sign-in check when the app opens, updating from inside the app, the new logo and indigo theme.
- Build 202612110405 (Windows) and 202612110504 (macOS): smoother screen sharing on slow connections.
- Build 202612090301: Remote 2.0, with a permanent Remote ID, temporary passwords, favourites and the new workspace layout.

### What changed
- Build 202612120350: a computer that is installed again keeps its Remote ID instead of appearing as a new computer; outgoing sessions appear in history; the Enter key connects.
- All of these builds were unsigned betas; Windows and macOS warn on first run.
