# Fanqie Alarm (番茄闹钟)

[中文说明](README.md) · **English**

<p>
<img alt="platform" src="https://img.shields.io/badge/platform-Windows%2010%2F11%20x64-lightgrey">
<img alt="runtime" src="https://img.shields.io/badge/runtime-.NET%20Framework%204%20%2B%20WebView2-blue">
<img alt="network" src="https://img.shields.io/badge/network-none-brightgreen">
</p>

A Pomodoro timer for Windows that is **one HTML file inside a thin WebView2 host**.
All UI and logic live in `index.html`; the C# shell only opens a window and points it at the file.
No framework, no build step, no network: authoritative data lives in IndexedDB on your machine.

![Main window](docs/images/home.webp)

## Why this one

- **Readable end to end.** The whole app is a single, commented HTML file — you can audit it in an afternoon.
- **Actually offline.** No fonts, icons or scripts are fetched; `performance.getEntriesByType("resource")` is empty.
- **Pomodoro with teeth.** Strict mode (no pausing) and "study" mode (fullscreen, leaving the window aborts the session).

## Features

- Three timing modes: countdown, count-up (completes at the target), and untimed (just accumulates)
- Away detection: switching windows, minimising or suspending the machine pauses the clock; coming back decides whether to credit the gap
- Midnight split: a 22:00 → 01:00 session is booked per day, not by its end timestamp
- In-flight snapshot: closing or crashing restores the session as paused, never credits offline time
- Safe multi-window edits: tasks and settings merge through IndexedDB transactions; only one window can hold the active timer lock
- Tasks, task collections, give-up reasons, heatmap, focus-hours stats, white noise, desktop notifications
- CSV / JSON export (CSV escapes `= + - @` prefixes to stop formula injection)

## Build

Windows + the `csc` shipped with .NET Framework 4, plus the three WebView2 SDK binaries
(`Microsoft.Web.WebView2.Core.dll`, `Microsoft.Web.WebView2.WinForms.dll`, `WebView2Loader.dll`)
from the `Microsoft.Web.WebView2` NuGet package (`lib/net45` and `runtimes/win-x64/native`).
They are not committed.

```bash
bash native/build_glass.sh <output-dir>   # dev shell, no icon (in-place rebuild fails: script copies onto itself)
bash native/build_ship.sh                 # complete portable folder -> native/dist/ (SHIP build ignores debug args)
```

## Verification

```bash
npm ci                                       # test-only fake-indexeddb dependency
npm run test:all                             # IndexedDB, page transactions, storage, security, audio, timing, mutation gates
PYTHONIOENCODING=utf-8 python 验收/page_storage_e2e.py  # two WebView2 targets, isolated profile
node 验收/timing_harness.js index.html after   # 42-row timing truth table, cut from the live file
node 验收/falsify_timing.js                    # 62 in-memory mutations, each must be named on failure
node 验收/test_hardening.js && node 验收/test_hardening.js --selftest    # 26 checks + 8 mutations
node 验收/test_audio_guard.js && node 验收/test_audio_guard.js --selftest  # 23 checks + 7 mutations
```

All gates use throw-away profiles and injected clocks; the audio suite uses a fake `AudioContext`,
so it never plays a sound. Each suite prints its own PASS/FAIL and known-answer self-test.

## Where data lives

`%LOCALAPPDATA%\FanqieAlarm\webview2` stores the authoritative `fanqie-alarm` IndexedDB database. Legacy `localStorage` is imported once and retained only as a rollback copy. Use JSON export to move data between machines.

The “Data & recovery” card shows revision, runtime snapshots, corrupt raw data, deleted records, and the seven latest rollback backups. Import, wipe, and backup restore create a safety backup and commit under the timer lock.

The native host uses a PerMonitorV2 manifest. Release builds disable debug switches such as `--url/--udf/--status/--cdp`, restrict navigation to the bundled page, and deny WebView2 permission requests. Window bounds and maximized state live at `%LOCALAPPDATA%\FanqieAlarm\window.json` and fall back when a monitor is removed. Host exceptions are logged locally at `%LOCALAPPDATA%\FanqieAlarm\host.log`.

## Known limits

- Unsigned: SmartScreen will ask for "More info → Run anyway" on first launch.
- 64-bit Windows 10/11 only (`WebView2Loader.dll` is x64); 32-bit untested.
- "Study" mode can't lock other programs — it can only go fullscreen and abort when you switch away.
- No sync, no accounts, no mobile client. Those are deliberate omissions.

## License

See `LICENSE.txt`: free to use and to copy the whole folder to family and friends; no rebranding as your own work,
no commercial resale. Third-party components (Microsoft Edge WebView2) are covered in `THIRD_PARTY_NOTICES.txt`.

## Delivery record

See [DELIVERY-2026-11-27.md](docs/DELIVERY-2026-11-27.md) for the 2026-11-27 reliability, accessibility, and native-host delivery.

## Feedback

Open an [issue](../../issues) with your Windows version, the steps, and which part broke
(won't start / timing wrong / data lost). If it failed to start, paste the dialog text — it names the cause.

---

## More from the same author

- [LuHui Player](https://github.com/gedouluhui/luhui-player) — a Windows video player built on mpv with a hand-drawn Fluent UI
- [LuHui Music Player](https://github.com/gedouluhui/luhui-music-player) — WinUI 3 shell + WASAPI exclusive-mode music player
- [pc-phone-proxy](https://github.com/gedouluhui/pc-phone-proxy) — auto-selecting proxy for Windows and Android
