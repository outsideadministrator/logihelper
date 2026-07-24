'use strict';
/**
 * hidpp.js -- HID++ 2.0 BACKLIGHT2 (feature 0x1982) over raw HID reports.
 *
 * A JavaScript port of mxkeys_hid.py. node-hid is the Node binding for the
 * very same hidapi library the Python version used, so the wire protocol is
 * identical -- only the I/O style changed: reads are event driven here so the
 * Electron main thread never blocks.
 *
 * Report layout
 *   short (0x10,  7 bytes): [0x10, devIdx, featIdx, (func << 4) | swId, p0, p1, p2]
 *   long  (0x11, 20 bytes): [0x11, devIdx, featIdx, (func << 4) | swId, p0 .. p15]
 *
 * BACKLIGHT2 getInfo (function 0x00) -- 12 byte reply, little endian:
 *   <BBBHBHHH -> enabled, options, supported, effects, level, dho, dhi, dpow
 *   mode = (options >> 3) & 0x03   (1 = automatic/proximity, 3 = manual)
 *
 * BACKLIGHT2 setInfo (function 0x01) -- 10 byte payload, little endian:
 *   <BBBBHHH  -> enabled, options, 0xFF, level, dho, dhi, dpow
 *
 * Protocol references: Solaar hidpp20.py (class Backlight) and
 * settings_templates.py (class Backlight2); MXLightkeeper reverse-engineering
 * notes.
 */

const LOGITECH_VID = 0x046d;

const REPORT_SHORT = 0x10;
const REPORT_LONG = 0x11;
const REPORT_VERY_LONG = 0x12;

const SHORT_LEN = 7;
const LONG_LEN = 20;

const SW_ID = 0x01;

const FEATURE_ROOT = 0x0000;
const FEATURE_BACKLIGHT2 = 0x1982;

const ROOT_FN_GET_FEATURE = 0x00;
const BACKLIGHT2_FN_GET_INFO = 0x00;
const BACKLIGHT2_FN_SET_INFO = 0x01;

const MODE_OFF = 0x00;
const MODE_AUTO = 0x01;
const MODE_MANUAL = 0x03;

const MODE_NAMES = {
  [MODE_OFF]: 'off/permanent',
  0x02: 'reserved',
  [MODE_AUTO]: 'automatic',
  [MODE_MANUAL]: 'manual',
};

const REQUEST_TIMEOUT_MS = 1200;
const PROBE_TIMEOUT_MS = 350;
const PROBE_ATTEMPTS = 2;

const HIDPP20_ERROR_SUB_ID = 0xff;
const HIDPP10_ERROR_SUB_ID = 0x8f;

const HIDPP20_ERRORS = {
  0x00: 'no error',
  0x01: 'unknown',
  0x02: 'invalid argument',
  0x03: 'out of range',
  0x04: 'hardware error',
  0x05: 'logitech internal',
  0x06: 'invalid feature index',
  0x07: 'invalid function id',
  0x08: 'busy',
  0x09: 'unsupported',
};

const HIDPP10_ERRORS = {
  0x00: 'no error',
  0x01: 'invalid sub id',
  0x02: 'invalid address',
  0x03: 'invalid value',
  0x04: 'connect fail',
  0x05: 'too many devices',
  0x06: 'already exists',
  0x07: 'busy',
  0x08: 'unknown device',
  0x09: 'resource error',
  0x0a: 'request unavailable',
  0x0b: 'invalid parameter value',
  0x0c: 'wrong pin code',
};

/** Receiver product ids, used only to rank candidates -- probing decides. */
const UNIFYING_PIDS = new Set([0xc52b, 0xc532, 0xc52f, 0xc534]);
const BOLT_PIDS = new Set([0xc548, 0xc549]);
const NANO_PIDS = new Set([
  0xc518, 0xc519, 0xc51a, 0xc51b, 0xc521, 0xc525, 0xc526, 0xc52e,
  0xc531, 0xc534, 0xc535, 0xc537, 0xc53a, 0xc53d, 0xc53f, 0xc541,
  0xc542, 0xc545, 0xc546, 0xc547, 0xc54d,
]);
const RECEIVER_PIDS = new Set([...UNIFYING_PIDS, ...BOLT_PIDS, ...NANO_PIDS]);
const MXKEYS_PIDS = new Set([
  0x4090, 0x408a, 0xb350, 0xb35b, 0xb361, 0xb37b, 0xb37c,
]);

const RECEIVER_DEV_INDEXES = [0x01, 0x02, 0x03, 0x04, 0x05, 0x06];
const DIRECT_DEV_INDEXES = [0x01, 0xff];

// --------------------------------------------------------------------------
// Errors
// --------------------------------------------------------------------------

class HidppError extends Error {
  constructor(code, featureIndex, func, protocol = '2.0') {
    const table = protocol === '2.0' ? HIDPP20_ERRORS : HIDPP10_ERRORS;
    const name = table[code] || 'unknown';
    super(
      `HID++ ${protocol} error 0x${code.toString(16).padStart(2, '0')} (${name})` +
        ` feature=0x${(featureIndex ?? 0).toString(16).padStart(2, '0')}` +
        ` function=0x${(func ?? 0).toString(16).padStart(2, '0')}`
    );
    this.name = 'HidppError';
    this.code = code;
    this.featureIndex = featureIndex;
    this.func = func;
    this.protocol = protocol;
    this.errorName = name;
  }
}

class HidppTimeoutError extends Error {
  constructor(message) {
    super(message);
    this.name = 'HidppTimeoutError';
  }
}

// --------------------------------------------------------------------------
// Report packing
// --------------------------------------------------------------------------

function packShort(devIdx, featIdx, func, params = [], swId = SW_ID) {
  if (params.length > 3) throw new RangeError('short report carries at most 3 parameter bytes');
  const report = new Uint8Array(SHORT_LEN);
  report[0] = REPORT_SHORT;
  report[1] = devIdx & 0xff;
  report[2] = featIdx & 0xff;
  report[3] = ((func & 0x0f) << 4) | (swId & 0x0f);
  report.set(params, 4);
  return report;
}

function packLong(devIdx, featIdx, func, params = [], swId = SW_ID) {
  if (params.length > 16) throw new RangeError('long report carries at most 16 parameter bytes');
  const report = new Uint8Array(LONG_LEN);
  report[0] = REPORT_LONG;
  report[1] = devIdx & 0xff;
  report[2] = featIdx & 0xff;
  report[3] = ((func & 0x0f) << 4) | (swId & 0x0f);
  report.set(params, 4);
  return report;
}

/**
 * Decide what an incoming report means for a pending request.
 * Returns 'reply', an HidppError to raise, or null when it is unrelated
 * traffic (a notification for another feature, say) and we should keep waiting.
 */
function classifyReport(bytes, devIdx, featIdx, expectedFunc) {
  if (bytes.length < 5) return null;
  if (![REPORT_SHORT, REPORT_LONG, REPORT_VERY_LONG].includes(bytes[0])) return null;
  if (bytes[1] !== (devIdx & 0xff)) return null;

  // HID++ 2.0 error: [id, dev, 0xFF, featIdx, func|swId, err]
  if (bytes[2] === HIDPP20_ERROR_SUB_ID && bytes.length >= 6) {
    if (bytes[3] === (featIdx & 0xff) && bytes[4] === expectedFunc) {
      return new HidppError(bytes[5], bytes[3], bytes[4], '2.0');
    }
    return null;
  }

  // HID++ 1.0 error: [id, dev, 0x8F, subId, address, err]. A receiver answers
  // like this when the paired device is unreachable (0x04 connect fail).
  if (bytes[2] === HIDPP10_ERROR_SUB_ID && bytes.length >= 6) {
    if (bytes[3] === (featIdx & 0xff) && bytes[4] === expectedFunc) {
      return new HidppError(bytes[5], bytes[3], bytes[4], '1.0');
    }
    return null;
  }

  if (bytes[2] === (featIdx & 0xff) && bytes[3] === expectedFunc) return 'reply';
  return null;
}

// --------------------------------------------------------------------------
// Device enumeration helpers
// --------------------------------------------------------------------------

/**
 * Group the HID collections that belong to one physical interface.
 *
 * On Windows hidapi enumerates each top-level collection separately, so a
 * single HID++ interface appears twice: `...&Col01` carries report 0x10 and
 * `...&Col02` carries report 0x11. Both handles must be open at once or the
 * long write that actually sets the backlight fails.
 *
 * A Windows path looks like
 *   \\?\HID#VID_046D&PID_C548&MI_02&Col01#a&2cff647e&0&0000#{guid}
 *            `------ hardware id -----' `-- instance --' `-guid-'
 * Both the `&Col01` token and the trailing collection index of the instance
 * vary between collections. Dropping only `&Col` would merge two identical
 * receivers on the same machine into one bogus transport, so normalise both.
 */
function groupKey(info) {
  const path = String(info.path || '');
  const parts = path.split('#');
  let base = path;
  if (parts.length >= 3) {
    const hardwareId = parts[1].replace(/&col[0-9a-f]+/gi, '');
    const instanceId = parts[2].replace(/&[^&]*$/, '');
    base = [parts[0], hardwareId, instanceId, ...parts.slice(3)].join('#');
  }
  return [
    info.vendorId,
    info.productId,
    info.interface,
    info.serialNumber || '',
    base,
  ].join('|');
}

/** 'receiver' | 'direct' | 'unknown' | null (= not a candidate). */
function classifyDevice(info) {
  const usagePage = Number(info.usagePage || 0);
  const product = String(info.product || '').toLowerCase();
  if (usagePage === 0xff00) return 'receiver';
  if (
    (usagePage === 0x0001 || usagePage === 0x000c) &&
    (product.includes('mx keys') || product.includes('logi'))
  ) {
    return 'direct';
  }
  // Some hidapi builds do not report a usage page at all; keep those as a
  // last-resort tier rather than discarding them.
  if (usagePage === 0) return 'unknown';
  return null;
}

const KIND_RANK = { receiver: 0, direct: 1, unknown: 2 };

function candidateGroups(deviceList) {
  const groups = new Map();
  for (const info of deviceList) {
    const kind = classifyDevice(info);
    if (!kind) continue;
    const key = groupKey(info);
    let group = groups.get(key);
    if (!group) {
      group = { kind, infos: [] };
      groups.set(key, group);
    }
    if (KIND_RANK[kind] < KIND_RANK[group.kind]) group.kind = kind;
    group.infos.push(info);
  }

  return [...groups.values()].sort((a, b) => {
    const byKind = KIND_RANK[a.kind] - KIND_RANK[b.kind];
    if (byKind) return byKind;
    const known = (g) =>
      RECEIVER_PIDS.has(Number(g.infos[0].productId)) ||
      MXKEYS_PIDS.has(Number(g.infos[0].productId))
        ? 0
        : 1;
    const byKnown = known(a) - known(b);
    if (byKnown) return byKnown;
    return Number(a.infos[0].productId) - Number(b.infos[0].productId);
  });
}

// --------------------------------------------------------------------------
// Transport
// --------------------------------------------------------------------------

/**
 * One logical HID++ endpoint backed by one or more raw HID handles.
 *
 * Reads are event driven (node-hid's async mode), so nothing here blocks the
 * event loop. Requests are serialised through a promise chain because a HID++
 * reply carries no request id -- only one may be outstanding at a time.
 */
class HidppTransport {
  constructor(entries) {
    if (!entries.length) throw new Error('HidppTransport needs at least one handle');
    this.entries = entries;
    this.info = entries[0].info;
    this._inbox = [];
    this._waiter = null;
    this._chain = Promise.resolve();
    this._closed = false;
    this._ioErrors = [];

    for (const entry of this.entries) {
      entry.device.on('data', (buffer) => this._onData(buffer));
      // node-hid throws if 'error' has no listener.
      entry.device.on('error', (err) => this._ioErrors.push(String(err && err.message) || String(err)));
    }
  }

  get productString() {
    return String(this.info.product || '').trim();
  }

  get productId() {
    return Number(this.info.productId || 0);
  }

  describe() {
    const hex = (n, w) => Number(n || 0).toString(16).toUpperCase().padStart(w, '0');
    return (
      `${this.productString || '<unnamed>'} [${hex(this.info.vendorId, 4)}:${hex(this.info.productId, 4)}]` +
      ` usage_page=0x${hex(this.info.usagePage, 4)} (${this.entries.length} interface${this.entries.length === 1 ? '' : 's'})`
    );
  }

  _onData(buffer) {
    const bytes = Uint8Array.from(buffer);
    const waiter = this._waiter;
    if (waiter) {
      const verdict = classifyReport(bytes, waiter.devIdx, waiter.featIdx, waiter.expectedFunc);
      if (verdict) {
        this._waiter = null;
        clearTimeout(waiter.timer);
        if (verdict === 'reply') waiter.resolve(bytes.slice(4));
        else waiter.reject(verdict);
        return;
      }
    }
    this._inbox.push(bytes);
    if (this._inbox.length > 64) this._inbox.shift();
  }

  _orderedDevices(reportId) {
    const wanted = reportId === REPORT_SHORT ? 1 : 2;
    const preferred = [];
    const rest = [];
    for (const entry of this.entries) {
      (Number(entry.info.usage) === wanted ? preferred : rest).push(entry.device);
    }
    return [...preferred, ...rest];
  }

  write(report) {
    const failures = [];
    for (const device of this._orderedDevices(report[0])) {
      try {
        const written = device.write(Array.from(report));
        if (written > 0) return;
        failures.push(`write returned ${written}`);
      } catch (err) {
        failures.push(String((err && err.message) || err));
      }
    }
    throw new Error(`HID write failed: ${failures.join('; ') || 'no handle'}`);
  }

  /** Serialised HID++ request. Resolves with the reply payload (bytes 4+). */
  request(devIdx, featIdx, func, params = [], options = {}) {
    const run = () => this._request(devIdx, featIdx, func, params, options);
    const result = this._chain.then(run, run);
    this._chain = result.then(
      () => undefined,
      () => undefined
    );
    return result;
  }

  _request(devIdx, featIdx, func, params, options) {
    const {
      long = false,
      timeout = REQUEST_TIMEOUT_MS,
      swId = SW_ID,
    } = options;

    if (this._closed) return Promise.reject(new Error('transport is closed'));

    const useLong = long || params.length > 3;
    const report = useLong
      ? packLong(devIdx, featIdx, func, params, swId)
      : packShort(devIdx, featIdx, func, params, swId);

    // Drop buffered notifications so they cannot be mistaken for our reply.
    this._inbox.length = 0;

    const expectedFunc = ((func & 0x0f) << 4) | (swId & 0x0f);

    return new Promise((resolve, reject) => {
      const waiter = { devIdx, featIdx, expectedFunc, resolve, reject, timer: null };
      waiter.timer = setTimeout(() => {
        if (this._waiter === waiter) this._waiter = null;
        reject(
          new HidppTimeoutError(
            `no HID++ reply for devIdx=0x${devIdx.toString(16)} featIdx=0x${featIdx.toString(16)} func=0x${func.toString(16)}`
          )
        );
      }, timeout);
      this._waiter = waiter;

      try {
        this.write(report);
      } catch (err) {
        this._waiter = null;
        clearTimeout(waiter.timer);
        reject(err);
      }
    });
  }

  close() {
    this._closed = true;
    if (this._waiter) {
      clearTimeout(this._waiter.timer);
      this._waiter.reject(new Error('transport closed'));
      this._waiter = null;
    }
    for (const entry of this.entries) {
      try {
        entry.device.close();
      } catch {
        /* already gone */
      }
    }
    this.entries = [];
  }
}

// --------------------------------------------------------------------------
// Feature discovery
// --------------------------------------------------------------------------

/**
 * Root feature (index 0, function 0x00 = getFeature) maps a 16-bit feature id
 * onto this device's feature index. Returns { index, reason }.
 */
async function probeFeatureIndex(transport, devIdx, featureId, {
  timeout = PROBE_TIMEOUT_MS,
  attempts = PROBE_ATTEMPTS,
} = {}) {
  const params = [(featureId >> 8) & 0xff, featureId & 0xff, 0x00];
  let reason = 'no reply';

  for (let attempt = 0; attempt < attempts; attempt += 1) {
    let reply;
    try {
      reply = await transport.request(devIdx, FEATURE_ROOT, ROOT_FN_GET_FEATURE, params, { timeout });
    } catch (err) {
      if (err instanceof HidppError) {
        // An explicit error is a definitive answer -- do not retry.
        return { index: null, reason: err.message };
      }
      if (err instanceof HidppTimeoutError) {
        // A sleeping wireless device ignores the first request; the attempt
        // itself wakes it up, so try once more before giving up.
        reason = `no reply after ${attempt + 1} attempt(s)`;
        continue;
      }
      return { index: null, reason: `write failed: ${(err && err.message) || err}` };
    }
    if (!reply || !reply[0]) return { index: null, reason: 'feature not supported' };
    return { index: reply[0], reason: 'ok' };
  }
  return { index: null, reason };
}

// --------------------------------------------------------------------------
// BACKLIGHT2
// --------------------------------------------------------------------------

function parseBacklightState(reply) {
  if (!reply || reply.length < 12) {
    throw new HidppError(0x01, null, BACKLIGHT2_FN_GET_INFO);
  }
  const view = new DataView(Uint8Array.from(reply.slice(0, 12)).buffer);
  const enabled = view.getUint8(0);
  const options = view.getUint8(1);
  const supported = view.getUint8(2);
  const effects = view.getUint16(3, true);
  const level = view.getUint8(5);
  const dho = view.getUint16(6, true);
  const dhi = view.getUint16(8, true);
  const dpow = view.getUint16(10, true);

  return {
    enabled,
    mode: (options >> 3) & 0x03,
    level,
    optionsRaw: options,
    supported,
    effects,
    dho,
    dhi,
    dpow,
    autoSupported: Boolean(supported & 0x08),
    tempSupported: Boolean(supported & 0x10),
    permSupported: Boolean(supported & 0x20),
    get modeName() {
      return MODE_NAMES[this.mode] || `0x${this.mode.toString(16)}`;
    },
  };
}

function buildBacklightPayload(state) {
  const options = (state.optionsRaw & 0x07) | ((state.mode & 0x03) << 3);
  const level = state.mode === MODE_MANUAL ? state.level : 0;
  const payload = new Uint8Array(10);
  const view = new DataView(payload.buffer);
  view.setUint8(0, state.enabled & 0xff);
  view.setUint8(1, options & 0xff);
  view.setUint8(2, 0xff);
  view.setUint8(3, level & 0xff);
  view.setUint16(4, state.dho & 0xffff, true);
  view.setUint16(6, state.dhi & 0xffff, true);
  view.setUint16(8, state.dpow & 0xffff, true);
  return payload;
}

async function backlightRead(transport, devIdx, featIdx) {
  const reply = await transport.request(devIdx, featIdx, BACKLIGHT2_FN_GET_INFO);
  return parseBacklightState(reply);
}

async function backlightWrite(transport, devIdx, featIdx, state) {
  const payload = buildBacklightPayload(state);
  const reply = await transport.request(devIdx, featIdx, BACKLIGHT2_FN_SET_INFO, payload, { long: true });
  return reply != null;
}

async function backlightSetMode(transport, devIdx, featIdx, mode, { enabled, level } = {}) {
  const current = await backlightRead(transport, devIdx, featIdx);
  const next = {
    ...current,
    mode: mode & 0x03,
    enabled: enabled === undefined ? current.enabled : enabled ? 1 : 0,
    level: level === undefined ? current.level : level & 0xff,
  };
  if (!(await backlightWrite(transport, devIdx, featIdx, next))) {
    throw new HidppError(0x01, featIdx, BACKLIGHT2_FN_SET_INFO);
  }
  return next;
}

/** Daytime: backlight completely off. */
async function backlightDisable(transport, devIdx, featIdx) {
  const current = await backlightRead(transport, devIdx, featIdx);
  const next = { ...current, enabled: 0 };
  if (!(await backlightWrite(transport, devIdx, featIdx, next))) {
    throw new HidppError(0x01, featIdx, BACKLIGHT2_FN_SET_INFO);
  }
  return next;
}

/** Night: backlight on, automatic (proximity sensor) mode. */
async function backlightEnableAuto(transport, devIdx, featIdx) {
  const current = await backlightRead(transport, devIdx, featIdx);
  const next = { ...current, enabled: 1, mode: MODE_AUTO };
  if (!(await backlightWrite(transport, devIdx, featIdx, next))) {
    throw new HidppError(0x01, featIdx, BACKLIGHT2_FN_SET_INFO);
  }
  return next;
}

/** Night alternative: backlight on at a fixed level. */
async function backlightSetManual(transport, devIdx, featIdx, level) {
  return backlightSetMode(transport, devIdx, featIdx, MODE_MANUAL, { enabled: true, level });
}

// --------------------------------------------------------------------------
// node-hid glue
// --------------------------------------------------------------------------

let hidModule = null;

function requireHid() {
  if (!hidModule) {
    // Lazy so the pure-logic parts of this file stay importable (and testable)
    // on a machine where the native module was never built.
    hidModule = require('node-hid');
  }
  return hidModule;
}

/** Injectable for tests. */
function setHidModule(mod) {
  hidModule = mod;
}

function listLogitechDevices() {
  const hid = requireHid();
  return hid.devices().filter((d) => Number(d.vendorId) === LOGITECH_VID);
}

function openTransport(infos) {
  const hid = requireHid();
  const entries = [];
  let lastError = null;
  for (const info of infos) {
    try {
      entries.push({ info, device: new hid.HID(info.path) });
    } catch (err) {
      lastError = err;
    }
  }
  if (!entries.length) {
    throw new Error(`could not open any HID handle (${(lastError && lastError.message) || 'unknown'})`);
  }
  return new HidppTransport(entries);
}

/**
 * Locate a Logitech device exposing BACKLIGHT2.
 *
 * Resolves with { transport, devIdx, featIdx, info, report } or
 * { transport: null, report } when nothing was found. `report` lists every
 * probe outcome so the UI can tell "keyboard asleep" from "no keyboard".
 */
async function findDevice({ onProbe } = {}) {
  const report = [];
  const groups = candidateGroups(listLogitechDevices());

  for (const group of groups) {
    let transport;
    try {
      transport = openTransport(group.infos);
    } catch (err) {
      report.push({ device: String(group.infos[0].product || '?'), devIdx: null, reason: `open failed: ${err.message}` });
      continue;
    }

    let indexes;
    if (group.kind === 'receiver') indexes = RECEIVER_DEV_INDEXES;
    else if (group.kind === 'direct') indexes = DIRECT_DEV_INDEXES;
    else indexes = [...new Set([...DIRECT_DEV_INDEXES, ...RECEIVER_DEV_INDEXES])];

    let found = null;
    for (const devIdx of indexes) {
      const { index, reason } = await probeFeatureIndex(transport, devIdx, FEATURE_BACKLIGHT2);
      const entry = { device: transport.describe(), devIdx, reason: index ? `BACKLIGHT2 @ 0x${index.toString(16)}` : reason };
      report.push(entry);
      if (onProbe) onProbe(entry);
      if (index) {
        found = { devIdx, featIdx: index };
        break;
      }
    }

    if (found) {
      return { transport, devIdx: found.devIdx, featIdx: found.featIdx, info: transport.info, report };
    }
    transport.close();
  }

  return { transport: null, devIdx: null, featIdx: null, info: null, report };
}

/**
 * True when a receiver reported a paired-but-unreachable slot, i.e. the
 * keyboard exists and is merely asleep or switched off.
 */
function sawSleepingDevice(report) {
  return report.some((entry) => /connect fail|unknown device/.test(entry.reason || ''));
}

module.exports = {
  LOGITECH_VID,
  REPORT_SHORT,
  REPORT_LONG,
  SHORT_LEN,
  LONG_LEN,
  SW_ID,
  FEATURE_ROOT,
  FEATURE_BACKLIGHT2,
  ROOT_FN_GET_FEATURE,
  BACKLIGHT2_FN_GET_INFO,
  BACKLIGHT2_FN_SET_INFO,
  MODE_OFF,
  MODE_AUTO,
  MODE_MANUAL,
  MODE_NAMES,
  PROBE_TIMEOUT_MS,
  PROBE_ATTEMPTS,
  REQUEST_TIMEOUT_MS,
  UNIFYING_PIDS,
  BOLT_PIDS,
  NANO_PIDS,
  RECEIVER_PIDS,
  MXKEYS_PIDS,
  RECEIVER_DEV_INDEXES,
  DIRECT_DEV_INDEXES,
  HidppError,
  HidppTimeoutError,
  HidppTransport,
  packShort,
  packLong,
  classifyReport,
  groupKey,
  classifyDevice,
  candidateGroups,
  probeFeatureIndex,
  parseBacklightState,
  buildBacklightPayload,
  backlightRead,
  backlightWrite,
  backlightSetMode,
  backlightDisable,
  backlightEnableAuto,
  backlightSetManual,
  listLogitechDevices,
  openTransport,
  findDevice,
  sawSleepingDevice,
  setHidModule,
};
