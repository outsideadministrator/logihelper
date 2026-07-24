'use strict';
/**
 * scheduler.js -- decides day/night and drives the keyboard.
 *
 * Electron-free on purpose: it takes a config object and a paths object, and
 * emits events. main.js turns those events into tray/UI updates.
 *
 * Events:
 *   'status'  (status)          -- whenever anything observable changed
 *   'log'     ({level, message, time})
 */

const { EventEmitter } = require('node:events');
const path = require('node:path');

const hidpp = require('./hidpp');
const sun = require('./sun');
const { resolveAction } = require('./config');

const PERIOD_DAY = 'day';
const PERIOD_NIGHT = 'night';

const MAX_LOG_ENTRIES = 200;

class Scheduler extends EventEmitter {
  constructor({ getConfig, userDataDir }) {
    super();
    this.getConfig = getConfig;
    this.cachePath = path.join(userDataDir, 'suncache.json');
    this.timer = null;
    this.running = false;

    this.status = {
      enabled: true,
      period: null,          // 'day' | 'night'
      appliedPeriod: null,   // last period actually written to the keyboard
      action: null,          // 'off' | 'auto' | 'manual'
      actionLabel: null,
      sunrise: null,
      sunset: null,
      sunSource: null,
      polar: null,
      device: null,          // human readable device description
      deviceState: null,     // last BACKLIGHT2 state read back
      deviceError: null,
      asleep: false,
      lastRun: null,
      lastChange: null,
      busy: false,
    };

    this.logs = [];
  }

  // -- logging ------------------------------------------------------------

  log(level, message) {
    const entry = { level, message, time: new Date().toISOString() };
    this.logs.push(entry);
    if (this.logs.length > MAX_LOG_ENTRIES) this.logs.shift();
    this.emit('log', entry);
  }

  get logger() {
    return {
      debug: (m) => this.log('debug', m),
      info: (m) => this.log('info', m),
      warn: (m) => this.log('warn', m),
      error: (m) => this.log('error', m),
    };
  }

  publish(patch = {}) {
    Object.assign(this.status, patch);
    this.emit('status', this.status);
  }

  // -- lifecycle ----------------------------------------------------------

  start() {
    if (this.running) return;
    this.running = true;
    this._schedule(0);
  }

  stop() {
    this.running = false;
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
  }

  /** Re-arm after a config change (interval may have moved). */
  reschedule() {
    if (!this.running) return;
    if (this.timer) clearTimeout(this.timer);
    this._schedule(0);
  }

  _schedule(delayMs) {
    if (!this.running) return;
    if (this.timer) clearTimeout(this.timer);
    this.timer = setTimeout(async () => {
      try {
        await this.tick();
      } catch (err) {
        this.log('error', `tick failed: ${(err && err.message) || err}`);
      }
      const minutes = this.getConfig().intervalMinutes;
      this._schedule(Math.max(1, minutes) * 60 * 1000);
    }, delayMs);
  }

  // -- the actual work ----------------------------------------------------

  /** Resolve today's sun times and derive the period. */
  async evaluate(now = new Date()) {
    const config = this.getConfig();
    const times = await sun.resolveSunTimes({
      latitude: config.latitude,
      longitude: config.longitude,
      timeZone: config.timeZone,
      source: config.sunSource,
      timeoutMs: config.netTimeoutMs,
      cachePath: this.cachePath,
      now,
      logger: this.logger,
    });

    const night = sun.isNightFor(times, now);
    const period = night ? PERIOD_NIGHT : PERIOD_DAY;
    const action = resolveAction(config, night);

    return { times, night, period, action };
  }

  /**
   * One scheduler pass.
   * `force` writes to the keyboard even when the period has not changed.
   */
  async tick({ force = false } = {}) {
    const config = this.getConfig();
    if (this.status.busy) {
      this.log('debug', 'tick skipped: a previous run is still in flight');
      return this.status;
    }

    this.publish({ busy: true, enabled: config.enabled });

    try {
      const now = new Date();
      const { times, period, action } = await this.evaluate(now);

      this.publish({
        period,
        action: action.action,
        actionLabel: action.label,
        sunrise: times.sunrise ? times.sunrise.toISOString() : null,
        sunset: times.sunset ? times.sunset.toISOString() : null,
        sunSource: times.source,
        polar: times.polar,
        lastRun: now.toISOString(),
      });

      if (times.polar) {
        this.log('info', `${times.polar}: no sunrise/sunset today, treating as ${period.toUpperCase()}`);
      } else {
        this.log(
          'info',
          `now=${sun.formatTimeInZone(now, config.timeZone)} ` +
            `sunrise=${sun.formatTimeInZone(times.sunrise, config.timeZone)} ` +
            `sunset=${sun.formatTimeInZone(times.sunset, config.timeZone)} ` +
            `[${times.source}] -> ${period.toUpperCase()}`
        );
      }

      if (!config.enabled) {
        this.log('info', 'scheduling is paused -- not touching the keyboard');
        return this.status;
      }

      if (!force && this.status.appliedPeriod === period) {
        this.log('debug', `period unchanged (${period}) -- nothing to do`);
        return this.status;
      }

      await this.apply(action, { period });
      return this.status;
    } finally {
      this.publish({ busy: false });
    }
  }

  /**
   * Write an instruction to the keyboard.
   * `period` is recorded only when the write succeeded, so a failed attempt is
   * retried on the next pass instead of being remembered as done.
   */
  async apply(action, { period = null } = {}) {
    const found = await hidpp.findDevice();

    if (!found.transport) {
      const asleep = hidpp.sawSleepingDevice(found.report);
      this.publish({
        device: null,
        asleep,
        deviceError: asleep
          ? 'Keyboard is paired but unreachable (asleep or switched off)'
          : 'No BACKLIGHT2 capable Logitech device found',
      });
      this.log(
        asleep ? 'warn' : 'error',
        asleep
          ? 'keyboard is paired but unreachable (asleep or off) -- will retry'
          : 'no BACKLIGHT2 capable Logitech device found'
      );
      return null;
    }

    const { transport, devIdx, featIdx } = found;
    try {
      let state;
      if (action.action === 'off') {
        state = await hidpp.backlightDisable(transport, devIdx, featIdx);
      } else if (action.action === 'manual') {
        state = await hidpp.backlightSetManual(transport, devIdx, featIdx, percentToLevel(action.level));
      } else {
        state = await hidpp.backlightEnableAuto(transport, devIdx, featIdx);
        if (!state.autoSupported) {
          this.log('warn', `device does not advertise automatic backlight support (supported=0x${state.supported.toString(16)}) -- wrote it anyway`);
        }
      }

      let readBack = null;
      try {
        readBack = await hidpp.backlightRead(transport, devIdx, featIdx);
      } catch {
        /* purely informational */
      }

      this.publish({
        device: transport.describe(),
        asleep: false,
        deviceError: null,
        appliedPeriod: period ?? this.status.appliedPeriod,
        lastChange: new Date().toISOString(),
        deviceState: readBack
          ? {
              enabled: readBack.enabled,
              mode: readBack.mode,
              modeName: readBack.modeName,
              level: readBack.level,
              autoSupported: readBack.autoSupported,
            }
          : null,
      });

      this.log('info', `backlight -> ${action.label}`);
      return state;
    } catch (err) {
      const message = (err && err.message) || String(err);
      this.publish({ deviceError: message });
      this.log('error', `failed to change the backlight: ${message}`);
      return null;
    } finally {
      transport.close();
    }
  }

  /** Manual override from the tray or the UI. Does not disturb appliedPeriod. */
  async applyManualOverride(kind) {
    const config = this.getConfig();
    if (kind === 'off') return this.apply({ action: 'off', label: 'OFF (manual override)' });
    if (kind === 'auto') return this.apply({ action: 'auto', label: 'AUTOMATIC (manual override)' });
    if (kind === 'manual') {
      return this.apply({
        action: 'manual',
        level: config.nightLevel,
        label: `MANUAL ${config.nightLevel}% (manual override)`,
      });
    }
    throw new Error(`unknown override: ${kind}`);
  }

  /** Full device dump for the diagnostics panel. */
  async inspect() {
    const found = await hidpp.findDevice();
    if (!found.transport) {
      return {
        found: false,
        asleep: hidpp.sawSleepingDevice(found.report),
        report: found.report,
        state: null,
      };
    }
    try {
      const state = await hidpp.backlightRead(found.transport, found.devIdx, found.featIdx);
      return {
        found: true,
        asleep: false,
        report: found.report,
        device: found.transport.describe(),
        devIdx: found.devIdx,
        featIdx: found.featIdx,
        state: {
          enabled: state.enabled,
          mode: state.mode,
          modeName: state.modeName,
          level: state.level,
          optionsRaw: state.optionsRaw,
          supported: state.supported,
          effects: state.effects,
          dho: state.dho,
          dhi: state.dhi,
          dpow: state.dpow,
          autoSupported: state.autoSupported,
          permSupported: state.permSupported,
        },
      };
    } finally {
      found.transport.close();
    }
  }
}

/** The BACKLIGHT2 level byte is 0..100 on every device seen so far. */
function percentToLevel(percent) {
  return Math.max(0, Math.min(100, Math.round(percent)));
}

module.exports = { Scheduler, PERIOD_DAY, PERIOD_NIGHT, percentToLevel };
