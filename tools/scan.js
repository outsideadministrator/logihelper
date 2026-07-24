'use strict';
/**
 * scan.js -- command line diagnostics without launching Electron.
 *
 *   node tools/scan.js            scan for the keyboard and dump its state
 *   node tools/scan.js auto       switch the backlight to automatic
 *   node tools/scan.js off        turn the backlight off
 *   node tools/scan.js manual 80  fixed level
 *   node tools/scan.js sun        resolve today's sunrise/sunset
 */

const hidpp = require('../src/main/hidpp');
const sun = require('../src/main/sun');

const hex = (n, w = 2) => `0x${Number(n).toString(16).padStart(w, '0')}`;

async function scan() {
  console.log('='.repeat(66));
  console.log('Logitech HID++ BACKLIGHT2 scan');
  console.log('='.repeat(66));

  const devices = hidpp.listLogitechDevices();
  const groups = hidpp.candidateGroups(devices);
  console.log(`Logitech HID devices: ${devices.length}, candidates: ${groups.length}`);
  for (const group of groups) {
    const head = group.infos[0];
    console.log(
      `  - ${group.kind.padEnd(8)} ${hex(head.vendorId, 4)}:${hex(head.productId, 4)}` +
        ` usage_page=${hex(head.usagePage, 4)} usages=[${group.infos.map((i) => hex(i.usage)).join(', ')}]` +
        `  ${JSON.stringify(String(head.product || '').trim())}`
    );
  }

  const found = await hidpp.findDevice({
    onProbe: (entry) => console.log(`    probe ${entry.device} devIdx=${hex(entry.devIdx)} -> ${entry.reason}`),
  });

  if (!found.transport) {
    console.log('\nNo BACKLIGHT2 capable Logitech device found.');
    if (hidpp.sawSleepingDevice(found.report)) {
      console.log('\nA receiver reported a paired-but-unreachable slot ("connect fail").');
      console.log('The keyboard is very likely asleep or switched off -- press a key and retry.');
    }
    return 2;
  }

  try {
    const state = await hidpp.backlightRead(found.transport, found.devIdx, found.featIdx);
    console.log(`\nDevice        : ${found.transport.describe()}`);
    console.log(`Device index  : ${hex(found.devIdx)}`);
    console.log(`BACKLIGHT2 idx: ${hex(found.featIdx)}`);
    console.log('\nBacklight state');
    console.log(`  enabled      : ${state.enabled} (${state.enabled ? 'on' : 'off'})`);
    console.log(`  mode         : ${state.mode} (${state.modeName})`);
    console.log(`  level        : ${state.level}`);
    console.log(`  options raw  : ${hex(state.optionsRaw)}`);
    console.log(`  supported    : ${hex(state.supported)} (auto=${state.autoSupported} perm=${state.permSupported})`);
    console.log(`  effects      : ${hex(state.effects, 4)}`);
    console.log(`  dho/dhi/dpow : ${state.dho} / ${state.dhi} / ${state.dpow} s`);
    return 0;
  } finally {
    found.transport.close();
  }
}

async function apply(command, level) {
  const found = await hidpp.findDevice();
  if (!found.transport) {
    console.error('No BACKLIGHT2 capable Logitech device found.');
    return 2;
  }
  try {
    let state;
    if (command === 'auto') state = await hidpp.backlightEnableAuto(found.transport, found.devIdx, found.featIdx);
    else if (command === 'off') state = await hidpp.backlightDisable(found.transport, found.devIdx, found.featIdx);
    else state = await hidpp.backlightSetManual(found.transport, found.devIdx, found.featIdx, level);
    console.log(
      `wrote: enabled=${state.enabled} mode=${state.mode} level=${state.level} ` +
        `dho=${state.dho} dhi=${state.dhi} dpow=${state.dpow}`
    );
    return 0;
  } finally {
    found.transport.close();
  }
}

async function sunInfo() {
  const config = {
    latitude: Number(process.env.MXKEYS_LAT || 41.0082),
    longitude: Number(process.env.MXKEYS_LON || 28.9784),
    timeZone: process.env.MXKEYS_TZ || 'Europe/Istanbul',
  };
  const times = await sun.resolveSunTimes({
    ...config,
    logger: { info: console.log, warn: console.warn, debug: () => {}, error: console.error },
  });
  const now = new Date();
  console.log(`location : ${config.latitude}, ${config.longitude} (${config.timeZone})`);
  console.log(`now      : ${sun.formatTimeInZone(now, config.timeZone)}`);
  if (times.polar) {
    console.log(`polar    : ${times.polar}`);
  } else {
    console.log(`sunrise  : ${sun.formatTimeInZone(times.sunrise, config.timeZone)}`);
    console.log(`sunset   : ${sun.formatTimeInZone(times.sunset, config.timeZone)}`);
  }
  console.log(`source   : ${times.source}`);
  console.log(`period   : ${sun.isNightFor(times, now) ? 'NIGHT' : 'DAY'}`);
  return 0;
}

async function main() {
  const [command = 'scan', arg] = process.argv.slice(2);
  if (command === 'scan') return scan();
  if (command === 'sun') return sunInfo();
  if (['auto', 'off'].includes(command)) return apply(command);
  if (command === 'manual') return apply('manual', Number(arg || 60));
  console.error('usage: node tools/scan.js [scan|sun|auto|off|manual <level>]');
  return 64;
}

main()
  .then((code) => process.exit(code))
  .catch((err) => {
    console.error(`ERROR: ${(err && err.stack) || err}`);
    process.exit(1);
  });
