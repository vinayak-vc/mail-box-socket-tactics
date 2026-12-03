# Self-update design (Electron app, Windows + macOS, no code-signing certificates)

Status: design agreed by the Owner. Cards: BT-25 (installers + CI), BT-26 (client updater), BT-29 (release publisher tool), BT-24 (app shell), BT-28 (docs).
Origin: the same architecture already runs in the Owner's Unity app on Windows and macOS against Cloudflare R2, with no certificates. We do **not** use electron-updater, autoUpdater or Squirrel (they need a signed app on macOS).

## 1. Hosting (Cloudflare R2, one public-read bucket per app, https)

```
<prefix>/<channel>/<platform>/latest.json                    no-cache, written LAST
<prefix>/<channel>/<platform>/<version>/<installer file>     immutable
<prefix>/<channel>/<platform>/<version>/manifest.json        immutable copy
```
channel = `prod` | `staging`. platform = `windows` | `macos-arm64` | `macos-x64` (separate keys, so a client downloads the right build; `linux` later).

## 2. Signed manifest (latest.json)

Fields: `schema`, `channel`, `platform`, `version` (dotted numeric, e.g. 1.4.2), `mandatory` (bool), `installerUrl` (https only), `installerSizeBytes`, `installerSha256`, `appFileName` (the .exe or .app the install leaves behind), `publishedUtc`, `releaseNotes` (max 1500 chars), `signature`.

Signature: RSA-3072 + SHA-256 (PKCS#1 v1.5, Node `crypto`) over a canonical payload: first line `APP-UPDATE-1`, then one field per line in a fixed order, `releaseNotes` LAST (a newline inside notes cannot be mistaken for a field boundary). Any other field containing a newline is rejected. Keys under 2048 bits are refused.

The PUBLIC key and manifest base URL are baked into the app (bundled JSON). The PRIVATE key lives only on the release machine, outside the repo, never in CI, logs or git.

### Client must verify, in this order
manifest shape, signature, channel + platform match, version strictly greater than `app.getVersion()` (numeric compare: 3.0.10 > 3.0.9), https URL, safe `appFileName` (letters, digits, space . _ - ( ) only, correct extension, no path separators); after download: exact size AND SHA-256. Any failure: delete the file, log, do nothing.

### Additions from the Lead review (not in the Unity original)
1. **installerUrl must start with the baked manifest base URL** (defence in depth on top of the signature).
2. **Re-verify size + SHA-256 immediately before executing the installer** (closes the gap between verify and run), and keep `userData/updates` private to the user (mode 0700 on macOS).
3. **Key loss / rotation**: if the private key is lost every installed app can never update again. Bundle a list of trusted public keys (`keyId` in the manifest), ship the NEXT key one release ahead, and keep an encrypted offline backup of the private key. Document the procedure.
4. **Release notes are plain text** in the renderer (never `innerHTML`).
5. **Windows install is per-user** (NSIS `perMachine: false`, install under the user's local programs folder): no UAC prompt, so a silent update does not depend on elevation. If a per-machine install is ever offered, keep the "declined UAC restarts the old app" path.
6. **Wait for the app by PID, not by sleeping 2 s**, on Windows too (a `cmd` loop on `tasklist /FI "PID eq <n>"`; no PowerShell dependency).
7. **The broker stops cleanly before quitting** (watchers, state saved) and the MCP launcher is a copy in the MailSocket home folder (BT-24), so replacing the app never fights a running agent.
8. **Freeze protection (optional)**: reject a manifest whose `publishedUtc` is older than the one already installed.
9. **Honest first-install note**: the update never triggers Gatekeeper/SmartScreen (the app downloads the file itself, so it carries no quarantine / Mark-of-the-Web). The FIRST install, downloaded in a browser, does. Document: Windows "More info > Run anyway"; macOS needs System Settings > Privacy & Security > "Open Anyway" (the right-click Open shortcut no longer works on recent macOS versions). Verify the exact wording on a real Mac before publishing instructions.

## 3. Client flow (main process, not renderer)

First check about 20 s after start, then every 6 h, plus a manual "Check for updates". Fetch `latest.json` with `Cache-Control: no-cache` and a timeout; offline = silently do nothing. A newer version: IPC to the renderer shows "Update available" (version, release notes, "Update now" / "Later"; `mandatory` = "Update now" only; "Later" suppresses that version for the session). "Update now": stream the installer to `userData/updates/<version>/` with progress events and a 90 s stall watchdog, verify, install. `--no-update` disables the updater.

### Windows
NSIS installer, run silently (`/S`, `/D=<current install dir>` as the LAST argument) from a detached hidden `cmd` that waits for this app to exit, runs the installer and waits for it, then starts the new exe if it exists, else the old one. Only validated, computed paths are passed; refuse paths containing a double quote or a percent sign. Then `app.quit()`.

### macOS
Distribute a `.dmg`. The client writes a `/bin/sh` script plus a params file (one value per line: pid, dmg path, old .app path, destination folder, new .app name, log path) and spawns it detached (`detached: true`, `stdio: 'ignore'`, `unref()`). The script waits for the pid to exit (max 60 s), `hdiutil attach -nobrowse -readonly` on a `mktemp` mount point, checks the new .app exists, `ditto` to a hidden staging name NEXT TO the old app (same volume), detaches, `xattr -dr com.apple.quarantine` on the staged copy, swaps with two renames (old to `.vc-old`, staged to the new name), deletes the backup, `open`s the new app. On ANY failure it restores the old app and opens it. Parameters are read from the file, never interpolated into the script. The destination folder must be writable (checked before starting; otherwise tell the user).

### Apple Silicon
An unsigned arm64 app does not launch: the build must be at least ad-hoc signed (`codesign --force --deep -s -` in an afterSign hook, or electron-builder `mac.identity: null` plus ad-hoc) and verified with `codesign -dv` and a real launch. Do not disable Gatekeeper, do not use sudo.

## 4. Publisher tool (`npm run release -- --channel prod --notes "..." [--mandatory]`)

Builds nothing itself: takes the finished installer path. Refuses a version that is not strictly higher than the live one or not dotted-numeric; computes size + SHA-256; builds and signs the manifest; self-verifies with the bundled public key (and checks the bundled public key matches the signing key); uploads installer, then `manifest.json`, then `latest.json` LAST (`@aws-sdk/client-s3`, or aws CLI with `--endpoint-url` and `--region auto`; for aws CLI v2.23+ set `AWS_REQUEST_CHECKSUM_CALCULATION=when_required` and `AWS_RESPONSE_CHECKSUM_VALIDATION=when_required` for R2); verifies through the PUBLIC URL (HEAD size, GET latest.json). Credentials come from an AWS profile or env vars. An optional release email goes out AFTER publishing and its failure never fails the release. The version is read from package.json / the build config, never from a file name (a past bug read the build number as the version and offered an endless update).

Who builds the installers: CI (GitHub Actions, Windows and macOS runners) builds and stores them as artifacts only; the signing key stays on the release machine, which downloads the artifacts and runs the release tool.

## 5. Secrets

R2 keys, the private signing key and any email API key are never printed, logged or committed. They live in env vars, a git-ignored file or the OS keychain. The R2 API token is scoped to ONE bucket. Add the key path and local settings to `.gitignore`.

## 6. Acceptance (nothing is "done" until these are run)

Unit tests: version compare, signature accept/reject (tampered url/flag/notes, wrong key), manifest validation (http url, `../` in file name, bad hash, unsigned). Real runs: publish 1.0.1 over an installed 1.0.0 on Windows and macOS (Intel and Apple Silicon if possible; app in /Applications and in a folder with spaces). Negative runs: flip one byte of the installer (rejected, old app keeps running); manifest signed by another key (rejected); cancel mid-download (no partial file); on Windows, a failed or declined install restarts the old app. Confirm the published `latest.json` has the right dotted version. Report what was run versus only reasoned about.
