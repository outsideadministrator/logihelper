'use strict';

const { test, describe } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { ConfigStore, normalise, resolveAction, DEFAULTS } = require('../src/main/config');
const { MODE_AUTO, MODE_MANUAL } = require('../src/main/hidpp');

const tmpDir = () => fs.mkdtempSync(path.join(os.tmpdir(), 'mxkeys-cfg-'));

describe('normalise', () => {
  test('an empty object yields the defaults', () => {
    assert.deepEqual(normalise({}), DEFAULTS);
  });

  test('coordinates are clamped to their valid range', () => {
    assert.equal(normalise({ latitude: 200 }).latitude, 90);
    assert.equal(normalise({ latitude: -200 }).latitude, -90);
    assert.equal(normalise({ longitude: 999 }).longitude, 180);
  });

  test('a comma decimal separator is accepted', () => {
    assert.equal(normalise({ latitude: '41,0082' }).latitude, 41.0082);
  });

  test('nonsense falls back instead of throwing', () => {
    assert.equal(normalise({ latitude: 'abc' }).latitude, DEFAULTS.latitude);
    assert.equal(normalise({ intervalMinutes: 'soon' }).intervalMinutes, DEFAULTS.intervalMinutes);
  });

  test('an invalid time zone falls back to the default', () => {
    assert.equal(normalise({ timeZone: 'Nowhere/Nothing' }).timeZone, DEFAULTS.timeZone);
    assert.equal(normalise({ timeZone: 'America/New_York' }).timeZone, 'America/New_York');
  });

  test('unknown enum values fall back', () => {
    assert.equal(normalise({ sunSource: 'telepathy' }).sunSource, DEFAULTS.sunSource);
    assert.equal(normalise({ nightMode: 'strobe' }).nightMode, DEFAULTS.nightMode);
  });

  test('the interval is clamped to something sane', () => {
    assert.equal(normalise({ intervalMinutes: 0 }).intervalMinutes, 1);
    assert.equal(normalise({ intervalMinutes: 9999 }).intervalMinutes, 60);
  });

  test('levels are clamped to 0..100', () => {
    assert.equal(normalise({ nightLevel: 500 }).nightLevel, 100);
    assert.equal(normalise({ dayLevel: -5 }).dayLevel, 0);
  });
});

describe('resolveAction', () => {
  const base = normalise({});

  test('day defaults to off', () => {
    assert.equal(resolveAction(base, false).action, 'off');
  });

  test('night defaults to automatic', () => {
    const action = resolveAction(base, true);
    assert.equal(action.action, 'auto');
    assert.equal(action.hidMode, MODE_AUTO);
  });

  test('manual night carries the level', () => {
    const config = normalise({ nightMode: 'manual', nightLevel: 75 });
    const action = resolveAction(config, true);
    assert.equal(action.action, 'manual');
    assert.equal(action.level, 75);
    assert.equal(action.hidMode, MODE_MANUAL);
  });

  test('the day period can be configured too', () => {
    const config = normalise({ dayMode: 'manual', dayLevel: 10 });
    assert.equal(resolveAction(config, false).level, 10);
  });
});

describe('ConfigStore', () => {
  test('a missing file loads the defaults', () => {
    const store = new ConfigStore(tmpDir());
    assert.deepEqual(store.load(), DEFAULTS);
  });

  test('a corrupt file loads the defaults rather than throwing', () => {
    const dir = tmpDir();
    fs.writeFileSync(path.join(dir, 'config.json'), 'not json at all', 'utf8');
    const store = new ConfigStore(dir);
    assert.deepEqual(store.load(), DEFAULTS);
  });

  test('saving persists and re-reads', () => {
    const dir = tmpDir();
    const store = new ConfigStore(dir);
    store.load();
    store.save({ latitude: 48.8566, longitude: 2.3522, timeZone: 'Europe/Paris', nightLevel: 80 });

    const reopened = new ConfigStore(dir).load();
    assert.equal(reopened.latitude, 48.8566);
    assert.equal(reopened.timeZone, 'Europe/Paris');
    assert.equal(reopened.nightLevel, 80);
  });

  test('a partial save keeps the untouched keys', () => {
    const dir = tmpDir();
    const store = new ConfigStore(dir);
    store.load();
    store.save({ nightLevel: 33 });
    assert.equal(store.data.timeZone, DEFAULTS.timeZone);
    assert.equal(store.data.nightLevel, 33);
  });
});
