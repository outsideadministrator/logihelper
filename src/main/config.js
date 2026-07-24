'use strict';
/**
 * config.js -- settings persisted as JSON in the app's userData directory.
 *
 * Deliberately Electron-free so it can be unit tested; the caller supplies the
 * directory.
 */

const fs = require('node:fs');
const path = require('node:path');

const { SOURCES, SOURCE_AUTO, isValidTimeZone } = require('./sun');
const { MODE_AUTO, MODE_MANUAL } = require('./hidpp');

const NIGHT_MODE_AUTO = 'auto'; // proximity sensor
const NIGHT_MODE_MANUAL = 'manual'; // fixed level
const DAY_MODE_OFF = 'off';
const DAY_MODE_AUTO = 'auto';
const DAY_MODE_MANUAL = 'manual';

const DEFAULTS = Object.freeze({
  enabled: true,
  latitude: 41.0082,
  longitude: 28.9784,
  timeZone: 'Europe/Istanbul',
  locationLabel: 'Istanbul',
  sunSource: SOURCE_AUTO,
  intervalMinutes: 5,
  nightMode: NIGHT_MODE_AUTO,
  nightLevel: 60,
  dayMode: DAY_MODE_OFF,
  dayLevel: 20,
  autoStart: true,
  startMinimised: true,
  netTimeoutMs: 5000,
});

function clamp(value, min, max) {
  return Math.min(max, Math.max(min, value));
}

function coerceNumber(value, fallback) {
  const n = typeof value === 'string' ? Number(value.replace(',', '.')) : Number(value);
  return Number.isFinite(n) ? n : fallback;
}

/** Force any input into a valid settings object. Never throws. */
function normalise(raw = {}) {
  const config = { ...DEFAULTS };

  config.enabled = raw.enabled !== undefined ? Boolean(raw.enabled) : DEFAULTS.enabled;
  config.latitude = clamp(coerceNumber(raw.latitude, DEFAULTS.latitude), -90, 90);
  config.longitude = clamp(coerceNumber(raw.longitude, DEFAULTS.longitude), -180, 180);

  config.timeZone =
    typeof raw.timeZone === 'string' && isValidTimeZone(raw.timeZone.trim())
      ? raw.timeZone.trim()
      : DEFAULTS.timeZone;

  config.locationLabel =
    typeof raw.locationLabel === 'string' && raw.locationLabel.trim()
      ? raw.locationLabel.trim().slice(0, 60)
      : DEFAULTS.locationLabel;

  config.sunSource = SOURCES.includes(raw.sunSource) ? raw.sunSource : DEFAULTS.sunSource;
  config.intervalMinutes = clamp(Math.round(coerceNumber(raw.intervalMinutes, DEFAULTS.intervalMinutes)), 1, 60);

  config.nightMode = [NIGHT_MODE_AUTO, NIGHT_MODE_MANUAL].includes(raw.nightMode)
    ? raw.nightMode
    : DEFAULTS.nightMode;
  config.nightLevel = clamp(Math.round(coerceNumber(raw.nightLevel, DEFAULTS.nightLevel)), 0, 100);

  config.dayMode = [DAY_MODE_OFF, DAY_MODE_AUTO, DAY_MODE_MANUAL].includes(raw.dayMode)
    ? raw.dayMode
    : DEFAULTS.dayMode;
  config.dayLevel = clamp(Math.round(coerceNumber(raw.dayLevel, DEFAULTS.dayLevel)), 0, 100);

  config.autoStart = raw.autoStart !== undefined ? Boolean(raw.autoStart) : DEFAULTS.autoStart;
  config.startMinimised = raw.startMinimised !== undefined ? Boolean(raw.startMinimised) : DEFAULTS.startMinimised;
  config.netTimeoutMs = clamp(Math.round(coerceNumber(raw.netTimeoutMs, DEFAULTS.netTimeoutMs)), 1000, 30000);

  return config;
}

/** Translate a day/night period plus settings into a backlight instruction. */
function resolveAction(config, night) {
  const mode = night ? config.nightMode : config.dayMode;
  const level = night ? config.nightLevel : config.dayLevel;

  if (mode === DAY_MODE_OFF) return { action: 'off', label: 'OFF' };
  if (mode === NIGHT_MODE_MANUAL) {
    return { action: 'manual', level, label: `MANUAL ${level}%`, hidMode: MODE_MANUAL };
  }
  return { action: 'auto', label: 'AUTOMATIC (proximity)', hidMode: MODE_AUTO };
}

class ConfigStore {
  constructor(directory, fileName = 'config.json') {
    this.filePath = path.join(directory, fileName);
    this.data = DEFAULTS;
  }

  load() {
    let raw = {};
    try {
      raw = JSON.parse(fs.readFileSync(this.filePath, 'utf8'));
    } catch {
      // Missing or corrupt config simply means "use the defaults".
    }
    this.data = normalise(raw);
    return this.data;
  }

  save(partial) {
    this.data = normalise({ ...this.data, ...partial });
    fs.mkdirSync(path.dirname(this.filePath), { recursive: true });
    fs.writeFileSync(this.filePath, `${JSON.stringify(this.data, null, 2)}\n`, 'utf8');
    return this.data;
  }
}

module.exports = {
  DEFAULTS,
  NIGHT_MODE_AUTO,
  NIGHT_MODE_MANUAL,
  DAY_MODE_OFF,
  DAY_MODE_AUTO,
  DAY_MODE_MANUAL,
  ConfigStore,
  normalise,
  resolveAction,
};
