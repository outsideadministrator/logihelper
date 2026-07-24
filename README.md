# MX Keys Backlight

Sunlight-aware backlight scheduler for the Logitech MX Keys S, as a Windows
tray application.

    daytime  ->  backlight OFF
    night    ->  backlight AUTOMATIC (proximity sensor)

No Python, no Solaar, no Logi Options+ involvement. The app talks HID++ 2.0
directly to the keyboard and works out sunrise/sunset itself.

## What it does

* Watches the clock against today's sunrise and sunset for your location.
* At sunset it switches the backlight to **automatic** — the keyboard lights up
  when your hands approach and fades when they leave.
* At sunrise it turns the backlight **off** completely.
* Both periods are configurable: either can be off, automatic, or a fixed level.
* Lives in the system tray. Closing the window only hides it.

## Install

Download `MX Keys Backlight Setup <version>.exe` from the
[latest release](https://github.com/outsideadministrator/logihelper/releases/latest)
and run it. Nothing else is required — Node, Electron and the native HID module
are all bundled.

The installer is unsigned, so SmartScreen will warn on first run: choose
*More info* → *Run anyway*.

To build it yourself:

```
npm install
npm run dist          # -> dist/MX Keys Backlight Setup 1.0.0.exe
```

## Development

```
npm start                          # run from source
npm test                           # unit + protocol tests (offline)
node tools/scan.js                 # find the keyboard, dump its backlight state
node tools/scan.js auto|off        # drive the backlight from the command line
node tools/scan.js sun             # resolve today's sunrise/sunset
node tools/make-icons.js           # regenerate assets/*.png
npx electron . --smoke-test        # boot headlessly and self check
```

Live network tests are opt in so the default suite stays offline-safe:

```
$env:MXKEYS_LIVE = '1'; node --test "test/*.test.js"
```

## How sunrise/sunset are resolved

In order, stopping at the first that works:

1. **Today's cache** — `%APPDATA%\MX Keys Backlight\suncache.json`. The scheduler
   runs every few minutes; without this it would hammer the APIs for two numbers
   that change once a day.
2. **api.sunrise-sunset.org**, then **api.open-meteo.com** as a backup.
3. **Local computation** — the NOAA sunrise equation, no network and no
   dependency. Measured against the online answer for Istanbul it lands within
   about two minutes, well below the check interval.

Set *Where from* to **Local computation only** to stay offline permanently.

Degenerate provider answers are rejected rather than trusted: inside the polar
circles sunrise-sunset.org replies `status=OK` with epoch placeholders and
open-meteo reports a midnight-to-midnight span. Both would produce an answer
that is correct only by accident of convention, so they fall through to the
local computation, which reports polar day and polar night exactly.

## Architecture

```
src/main/hidpp.js      HID++ 2.0 / BACKLIGHT2 (0x1982) over raw HID reports
src/main/sun.js        sunrise/sunset: cache -> internet -> NOAA equation
src/main/config.js     settings, validation, day/night -> action mapping
src/main/scheduler.js  the loop: decide the period, drive the keyboard
src/main/geo.js        optional location lookup from the public IP
src/main/main.js       Electron: tray, window, IPC   <- the only Electron file
src/preload/           the contextBridge surface
src/renderer/          settings UI
```

Everything except `main.js` is Electron-free, which is why the protocol and sun
logic can be unit tested with plain `node --test`.

## Protocol notes

BACKLIGHT2 getInfo (function `0x00`) returns 12 bytes, little endian:

```
<BBBHBHHH -> enabled, options, supported, effects, level, dho, dhi, dpow
mode           = (options >> 3) & 0x03      1 = automatic, 3 = manual
auto_supported = supported & 0x08
```

setInfo (function `0x01`) takes 10 bytes:

```
<BBBBHHH  -> enabled, options, 0xFF, level, dho, dhi, dpow
options = (options_raw & 0x07) | (mode << 3)
level   = 0 unless mode == manual
```

Two details that only show up on real hardware:

* **Windows splits the HID++ interface into two collections.** `...&Col01`
  carries the 7-byte short report and `...&Col02` the 20-byte long report. Both
  handles must be open at once or reads work while the write that actually sets
  the backlight fails. `groupKey()` pairs them — and deliberately keeps the
  device instance id, so two identical receivers on one machine do not get
  merged into one bogus transport.
* **A sleeping keyboard ignores the first request.** The probe retries once,
  and a receiver's HID++ 1.0 `connect fail` (0x04) is reported as "paired but
  unreachable" rather than "no keyboard", so the UI can tell you to press a key.

References: Solaar `hidpp20.py` (class `Backlight`) and `settings_templates.py`
(class `Backlight2`); MXLightkeeper's reverse-engineering notes.

## Troubleshooting

**"Keyboard asleep"** — press a key and hit *Re-check now*. A wireless keyboard
that has gone to sleep does not answer HID++ requests.

**"No keyboard"** — check it is powered on and paired. Logi Options+ can also
hold the HID++ endpoint; close it, or disable its backlight management.

**Logi Options+ fights the app** — both drive the same BACKLIGHT2 feature. If
Options+ keeps reapplying its own setting, turn off backlight management there.

**Settings and logs** — `%APPDATA%\MX Keys Backlight\config.json`. The
*Diagnostics* panel has a full device scan, and *Activity* shows the running log.
