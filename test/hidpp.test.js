'use strict';
/**
 * Protocol tests for hidpp.js, driven by a fake HID++ keyboard.
 *
 * A port of the Python suite (smoke.py) that validated the same wire format,
 * plus the Windows collection-grouping cases found on real hardware.
 */

const { test, describe } = require('node:test');
const assert = require('node:assert');
const { EventEmitter } = require('node:events');

const hidpp = require('../src/main/hidpp');

// --------------------------------------------------------------------------
// A minimal HID++ 2.0 device: root feature plus BACKLIGHT2 at index 0x0A.
// --------------------------------------------------------------------------

class FakeKeyboard extends EventEmitter {
  constructor({ devIdx = 0x01, backlightIndex = 0x0a, silent = false } = {}) {
    super();
    this.devIdx = devIdx;
    this.backlightIndex = backlightIndex;
    this.silent = silent;
    this.writes = [];
    this.payloads = [];
    // enabled, options(mode=auto), supported, effects, level, dho, dhi, dpow
    this.state = {
      enabled: 1,
      options: hidpp.MODE_AUTO << 3,
      supported: 0x38,
      effects: 0x0007,
      level: 50,
      dho: 5,
      dhi: 5,
      dpow: 300,
    };
  }

  close() {}

  _reply(bytes) {
    setImmediate(() => this.emit('data', Buffer.from(bytes)));
  }

  write(data) {
    const report = Uint8Array.from(data);
    this.writes.push(report);
    if (this.silent) return report.length;

    const [, dev, feat, funcSw] = report;
    const params = report.slice(4);
    const func = funcSw >> 4;
    assert.equal(dev, this.devIdx, 'request went to the wrong device index');

    // root getFeature
    if (feat === 0x00 && func === 0x00) {
      const featureId = (params[0] << 8) | params[1];
      const index = featureId === hidpp.FEATURE_BACKLIGHT2 ? this.backlightIndex : 0x00;
      const out = new Uint8Array(20);
      out.set([hidpp.REPORT_LONG, dev, feat, funcSw, index]);
      this._reply(out);
      return report.length;
    }

    if (feat === this.backlightIndex && func === hidpp.BACKLIGHT2_FN_GET_INFO) {
      const body = new Uint8Array(16);
      const view = new DataView(body.buffer);
      view.setUint8(0, this.state.enabled);
      view.setUint8(1, this.state.options);
      view.setUint8(2, this.state.supported);
      view.setUint16(3, this.state.effects, true);
      view.setUint8(5, this.state.level);
      view.setUint16(6, this.state.dho, true);
      view.setUint16(8, this.state.dhi, true);
      view.setUint16(10, this.state.dpow, true);
      const out = new Uint8Array(20);
      out.set([hidpp.REPORT_LONG, dev, feat, funcSw]);
      out.set(body, 4);
      this._reply(out);
      return report.length;
    }

    if (feat === this.backlightIndex && func === hidpp.BACKLIGHT2_FN_SET_INFO) {
      const view = new DataView(params.buffer, params.byteOffset, params.byteLength);
      const payload = {
        enabled: view.getUint8(0),
        options: view.getUint8(1),
        mask: view.getUint8(2),
        level: view.getUint8(3),
        dho: view.getUint16(4, true),
        dhi: view.getUint16(6, true),
        dpow: view.getUint16(8, true),
      };
      payload.mode = (payload.options >> 3) & 0x03;
      this.payloads.push(payload);
      this.state.enabled = payload.enabled;
      this.state.options = payload.options;
      this.state.level = payload.level;
      const out = new Uint8Array(20);
      out.set([hidpp.REPORT_LONG, dev, feat, funcSw]);
      this._reply(out);
      return report.length;
    }

    // Anything else -> HID++ 2.0 error 0x09 (unsupported)
    this._reply([hidpp.REPORT_SHORT, dev, 0xff, feat, funcSw, 0x09, 0x00]);
    return report.length;
  }
}

function transportFor(keyboard, info = { usage: 1, usagePage: 0xff00, product: 'Fake MX Keys S' }) {
  return new hidpp.HidppTransport([{ info, device: keyboard }]);
}

// --------------------------------------------------------------------------

describe('report packing', () => {
  test('short report layout', () => {
    const report = hidpp.packShort(0x01, 0x0a, 0x00, [0x19, 0x82, 0x00]);
    assert.equal(report.length, hidpp.SHORT_LEN);
    assert.deepEqual([...report.slice(0, 4)], [0x10, 0x01, 0x0a, 0x01]);
    assert.deepEqual([...report.slice(4)], [0x19, 0x82, 0x00]);
  });

  test('long report layout and zero padding', () => {
    const report = hidpp.packLong(0x02, 0x0a, 0x01, [0xde, 0xad, 0xbe, 0xef]);
    assert.equal(report.length, hidpp.LONG_LEN);
    assert.deepEqual([...report.slice(0, 4)], [0x11, 0x02, 0x0a, 0x11]);
    assert.ok(report.slice(8).every((b) => b === 0));
  });

  test('oversized parameter lists are rejected', () => {
    assert.throws(() => hidpp.packShort(1, 1, 0, [1, 2, 3, 4]), RangeError);
    assert.throws(() => hidpp.packLong(1, 1, 0, new Uint8Array(17)), RangeError);
  });
});

describe('report classification', () => {
  const expectedFunc = 0x01; // func 0, swId 1

  test('matching reply', () => {
    assert.equal(classify([0x11, 0x01, 0x0a, 0x01, 0xff]), 'reply');
  });

  test('reply for another device index is ignored', () => {
    assert.equal(classify([0x11, 0x02, 0x0a, 0x01, 0xff]), null);
  });

  test('reply for another feature is ignored', () => {
    assert.equal(classify([0x11, 0x01, 0x0b, 0x01, 0xff]), null);
  });

  test('notification (swId 0) is ignored', () => {
    assert.equal(classify([0x11, 0x01, 0x0a, 0x00, 0xff]), null);
  });

  test('HID++ 2.0 error becomes an HidppError', () => {
    const verdict = classify([0x10, 0x01, 0xff, 0x0a, 0x01, 0x09, 0x00]);
    assert.ok(verdict instanceof hidpp.HidppError);
    assert.equal(verdict.code, 0x09);
    assert.equal(verdict.protocol, '2.0');
  });

  test('HID++ 1.0 connect-fail becomes an HidppError', () => {
    const verdict = classify([0x10, 0x01, 0x8f, 0x0a, 0x01, 0x04, 0x00]);
    assert.ok(verdict instanceof hidpp.HidppError);
    assert.equal(verdict.errorName, 'connect fail');
    assert.equal(verdict.protocol, '1.0');
  });

  test('an unrelated 1.0 error does not hijack our request', () => {
    assert.equal(classify([0x10, 0x01, 0x8f, 0x0c, 0x31, 0x04, 0x00]), null);
  });

  function classify(bytes) {
    return hidpp.classifyReport(Uint8Array.from(bytes), 0x01, 0x0a, expectedFunc);
  }
});

describe('feature discovery', () => {
  test('finds BACKLIGHT2 at its device-specific index', async () => {
    const transport = transportFor(new FakeKeyboard());
    const { index, reason } = await hidpp.probeFeatureIndex(transport, 0x01, hidpp.FEATURE_BACKLIGHT2);
    assert.equal(index, 0x0a);
    assert.equal(reason, 'ok');
  });

  test('reports unsupported features as not found', async () => {
    const transport = transportFor(new FakeKeyboard());
    const { index, reason } = await hidpp.probeFeatureIndex(transport, 0x01, 0x1234);
    assert.equal(index, null);
    assert.equal(reason, 'feature not supported');
  });

  test('a silent device times out after retrying', async () => {
    const transport = transportFor(new FakeKeyboard({ silent: true }));
    const { index, reason } = await hidpp.probeFeatureIndex(transport, 0x01, hidpp.FEATURE_BACKLIGHT2, {
      timeout: 25,
      attempts: 2,
    });
    assert.equal(index, null);
    assert.match(reason, /no reply after 2 attempt/);
  });
});

describe('BACKLIGHT2 read', () => {
  test('decodes the 12 byte payload', async () => {
    const transport = transportFor(new FakeKeyboard());
    const state = await hidpp.backlightRead(transport, 0x01, 0x0a);
    assert.equal(state.enabled, 1);
    assert.equal(state.mode, hidpp.MODE_AUTO);
    assert.equal(state.level, 50);
    assert.equal(state.autoSupported, true); // 0x38 & 0x08
    assert.equal(state.permSupported, true); // 0x38 & 0x20
    assert.equal(state.dpow, 300);
    assert.equal(state.modeName, 'automatic');
  });

  test('a short payload is rejected', () => {
    assert.throws(() => hidpp.parseBacklightState(new Uint8Array(5)), hidpp.HidppError);
  });
});

describe('BACKLIGHT2 write', () => {
  test('daytime: disable clears the enabled byte and keeps everything else', async () => {
    const keyboard = new FakeKeyboard();
    const transport = transportFor(keyboard);
    await hidpp.backlightDisable(transport, 0x01, 0x0a);

    const payload = keyboard.payloads.at(-1);
    assert.equal(payload.enabled, 0);
    assert.equal(payload.mode, hidpp.MODE_AUTO, 'mode must be preserved');
    assert.equal(payload.level, 0, 'level is forced to 0 outside manual mode');
    assert.equal(payload.mask, 0xff);
    assert.deepEqual([payload.dho, payload.dhi, payload.dpow], [5, 5, 300]);
  });

  test('night: enable-auto sets enabled and automatic mode', async () => {
    const keyboard = new FakeKeyboard();
    const transport = transportFor(keyboard);
    await hidpp.backlightEnableAuto(transport, 0x01, 0x0a);

    const payload = keyboard.payloads.at(-1);
    assert.equal(payload.enabled, 1);
    assert.equal(payload.mode, hidpp.MODE_AUTO);
    assert.equal(payload.options & 0x07, 0, 'the low option bits must survive');
  });

  test('manual mode keeps the requested level', async () => {
    const keyboard = new FakeKeyboard();
    const transport = transportFor(keyboard);
    await hidpp.backlightSetManual(transport, 0x01, 0x0a, 80);

    const payload = keyboard.payloads.at(-1);
    assert.equal(payload.mode, hidpp.MODE_MANUAL);
    assert.equal(payload.level, 80);
    assert.equal(payload.enabled, 1);
  });

  test('the low option bits are preserved verbatim', () => {
    const payload = hidpp.buildBacklightPayload({
      enabled: 1,
      optionsRaw: 0b0000_0101,
      mode: hidpp.MODE_MANUAL,
      level: 42,
      dho: 1,
      dhi: 2,
      dpow: 3,
    });
    assert.equal(payload[1] & 0x07, 0b101);
    assert.equal((payload[1] >> 3) & 0x03, hidpp.MODE_MANUAL);
    assert.equal(payload[3], 42);
  });
});

describe('errors', () => {
  test('a device error surfaces as HidppError', async () => {
    const transport = transportFor(new FakeKeyboard());
    await assert.rejects(() => transport.request(0x01, 0x7f, 0x00), (err) => {
      assert.ok(err instanceof hidpp.HidppError);
      assert.equal(err.code, 0x09);
      return true;
    });
  });

  test('a silent device surfaces as HidppTimeoutError', async () => {
    const transport = transportFor(new FakeKeyboard({ silent: true }));
    await assert.rejects(
      () => transport.request(0x01, 0x0a, 0x00, [], { timeout: 25 }),
      hidpp.HidppTimeoutError
    );
  });

  test('requests are serialised, so replies cannot be crossed', async () => {
    const keyboard = new FakeKeyboard();
    const transport = transportFor(keyboard);
    const [a, b, c] = await Promise.all([
      hidpp.backlightRead(transport, 0x01, 0x0a),
      hidpp.backlightRead(transport, 0x01, 0x0a),
      hidpp.backlightRead(transport, 0x01, 0x0a),
    ]);
    for (const state of [a, b, c]) assert.equal(state.level, 50);
  });
});

describe('Windows collection grouping', () => {
  // Captured from a real machine with two Logi Bolt receivers plugged in.
  const recvA1 =
    '\\\\?\\HID#VID_046D&PID_C548&MI_02&Col01#a&2cff647e&0&0000#{4d1e55b2-f16f-11cf-88cb-001111000030}';
  const recvA2 =
    '\\\\?\\HID#VID_046D&PID_C548&MI_02&Col02#a&2cff647e&0&0001#{4d1e55b2-f16f-11cf-88cb-001111000030}';
  const recvB1 =
    '\\\\?\\HID#VID_046D&PID_C548&MI_02&Col01#9&275ca7a9&0&0000#{4d1e55b2-f16f-11cf-88cb-001111000030}';
  const recvB2 =
    '\\\\?\\HID#VID_046D&PID_C548&MI_02&Col02#9&275ca7a9&0&0001#{4d1e55b2-f16f-11cf-88cb-001111000030}';

  const info = (path, usage) => ({
    path,
    usage,
    usagePage: 0xff00,
    vendorId: 0x046d,
    productId: 0xc548,
    interface: 2,
    product: 'USB Receiver',
  });

  test('the two collections of one interface share a key', () => {
    assert.equal(hidpp.groupKey(info(recvA1, 1)), hidpp.groupKey(info(recvA2, 2)));
  });

  test('two identical receivers stay separate', () => {
    // Cutting the path at "&Col" alone would merge these into one bogus
    // 4-handle transport -- the bug this test locks down.
    assert.notEqual(hidpp.groupKey(info(recvA1, 1)), hidpp.groupKey(info(recvB1, 1)));
  });

  test('candidateGroups yields one group per physical receiver', () => {
    const groups = hidpp.candidateGroups([
      info(recvA1, 1),
      info(recvA2, 2),
      info(recvB1, 1),
      info(recvB2, 2),
    ]);
    assert.equal(groups.length, 2);
    for (const group of groups) {
      assert.equal(group.kind, 'receiver');
      assert.equal(group.infos.length, 2);
    }
  });

  test('non-Windows paths keep one handle per node', () => {
    const a = hidpp.groupKey({ path: '/dev/hidraw3', vendorId: 0x046d, productId: 0xc548, interface: 2 });
    const b = hidpp.groupKey({ path: '/dev/hidraw4', vendorId: 0x046d, productId: 0xc548, interface: 2 });
    assert.notEqual(a, b);
  });
});

describe('device classification', () => {
  test('vendor page 0xFF00 is a receiver candidate', () => {
    assert.equal(hidpp.classifyDevice({ usagePage: 0xff00, product: 'USB Receiver' }), 'receiver');
  });

  test('a Bluetooth MX Keys collection is a direct candidate', () => {
    assert.equal(hidpp.classifyDevice({ usagePage: 0x0001, product: 'MX KEYS S' }), 'direct');
  });

  test('an unrelated consumer-control collection is not a candidate', () => {
    assert.equal(hidpp.classifyDevice({ usagePage: 0x000c, product: 'Some Webcam' }), null);
  });

  test('a missing usage page falls into the last-resort tier', () => {
    assert.equal(hidpp.classifyDevice({ usagePage: 0, product: 'whatever' }), 'unknown');
  });
});

describe('scan report', () => {
  test('connect-fail is recognised as a sleeping keyboard', () => {
    assert.equal(
      hidpp.sawSleepingDevice([{ reason: 'HID++ 1.0 error 0x04 (connect fail) feature=0x00 function=0x01' }]),
      true
    );
  });

  test('an empty pairing slot is not a sleeping keyboard', () => {
    assert.equal(hidpp.sawSleepingDevice([{ reason: 'HID++ 1.0 error 0x09 (resource error)' }]), false);
  });
});
