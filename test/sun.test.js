'use strict';
/**
 * Deterministic tests for sun.js: the local NOAA computation, the provider
 * fallback chain, the daily cache, and the day/night boundary.
 *
 * Live network checks live in live.test.js (opt in with MXKEYS_LIVE=1).
 */

const { test, describe } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const sun = require('../src/main/sun');

const ISTANBUL = { latitude: 41.0082, longitude: 28.9784, timeZone: 'Europe/Istanbul' };

function tmpFile(name) {
  return path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'mxkeys-')), name);
}

const minutesBetween = (a, b) => Math.abs(a - b) / 60000;

describe('local computation (NOAA sunrise equation)', () => {
  test('matches the reference values measured from the online API', () => {
    // Captured from api.sunrise-sunset.org for Istanbul on 2026-07-24:
    // sunrise 02:51:04Z, sunset 17:30:11Z.
    const { sunrise, sunset } = sun.computeSunTimes(ISTANBUL.latitude, ISTANBUL.longitude, {
      year: 2026,
      month: 7,
      day: 24,
    });
    assert.ok(
      minutesBetween(sunrise, new Date('2026-07-24T02:51:04Z')) < 4,
      `sunrise off by ${minutesBetween(sunrise, new Date('2026-07-24T02:51:04Z')).toFixed(1)} min`
    );
    assert.ok(
      minutesBetween(sunset, new Date('2026-07-24T17:30:11Z')) < 4,
      `sunset off by ${minutesBetween(sunset, new Date('2026-07-24T17:30:11Z')).toFixed(1)} min`
    );
  });

  test('sunrise precedes transit precedes sunset', () => {
    const times = sun.computeSunTimes(ISTANBUL.latitude, ISTANBUL.longitude, { year: 2026, month: 7, day: 24 });
    assert.ok(times.sunrise < times.transit);
    assert.ok(times.transit < times.sunset);
  });

  test('Istanbul in July has a long day, in December a short one', () => {
    const july = sun.computeSunTimes(ISTANBUL.latitude, ISTANBUL.longitude, { year: 2026, month: 7, day: 24 });
    const december = sun.computeSunTimes(ISTANBUL.latitude, ISTANBUL.longitude, { year: 2026, month: 12, day: 21 });
    const hours = (t) => (t.sunset - t.sunrise) / 3600000;
    assert.ok(hours(july) > 14 && hours(july) < 15, `july day length ${hours(july).toFixed(2)}h`);
    assert.ok(hours(december) > 9 && hours(december) < 10, `december day length ${hours(december).toFixed(2)}h`);
  });

  test('the southern hemisphere is inverted', () => {
    const sydney = { latitude: -33.8688, longitude: 151.2093 };
    const july = sun.computeSunTimes(sydney.latitude, sydney.longitude, { year: 2026, month: 7, day: 24 });
    const january = sun.computeSunTimes(sydney.latitude, sydney.longitude, { year: 2026, month: 1, day: 15 });
    const hours = (t) => (t.sunset - t.sunrise) / 3600000;
    assert.ok(hours(july) < hours(january), 'July must be the short day in Sydney');
  });

  test('the equator is close to twelve hours all year', () => {
    for (const month of [1, 4, 7, 10]) {
      const times = sun.computeSunTimes(0, 0, { year: 2026, month, day: 15 });
      const hours = (times.sunset - times.sunrise) / 3600000;
      assert.ok(Math.abs(hours - 12.1) < 0.3, `month ${month}: ${hours.toFixed(2)}h`);
    }
  });

  test('polar day and polar night are reported exactly', () => {
    const longyearbyen = { latitude: 78.2232, longitude: 15.6267 };
    assert.throws(
      () => sun.computeSunTimes(longyearbyen.latitude, longyearbyen.longitude, { year: 2026, month: 7, day: 24 }),
      (err) => err instanceof sun.PolarError && err.kind === sun.POLAR_DAY
    );
    assert.throws(
      () => sun.computeSunTimes(longyearbyen.latitude, longyearbyen.longitude, { year: 2026, month: 12, day: 21 }),
      (err) => err instanceof sun.PolarError && err.kind === sun.POLAR_NIGHT
    );
  });
});

describe('timezone helpers', () => {
  test('localDateISO respects the zone, not the host', () => {
    // 22:30 UTC is already the next day in Istanbul (UTC+3).
    const instant = new Date('2026-07-24T22:30:00Z');
    assert.equal(sun.localDateISO(instant, 'Europe/Istanbul'), '2026-07-25');
    assert.equal(sun.localDateISO(instant, 'UTC'), '2026-07-24');
    assert.equal(sun.localDateISO(instant, 'America/New_York'), '2026-07-24');
  });

  test('valid and invalid zones are told apart', () => {
    assert.equal(sun.isValidTimeZone('Europe/Istanbul'), true);
    assert.equal(sun.isValidTimeZone('Nowhere/Nothing'), false);
  });
});

describe('day / night boundary', () => {
  const sunrise = new Date('2026-07-24T02:51:04Z');
  const sunset = new Date('2026-07-24T17:30:11Z');
  const shift = (base, ms) => new Date(base.valueOf() + ms);

  test('one second before sunset is day', () => {
    assert.equal(sun.isNight(shift(sunset, -1000), sunrise, sunset), false);
  });

  test('exactly at sunset it is night', () => {
    assert.equal(sun.isNight(sunset, sunrise, sunset), true);
  });

  test('exactly at sunrise it is day', () => {
    assert.equal(sun.isNight(sunrise, sunrise, sunset), false);
  });

  test('just before sunrise it is night', () => {
    assert.equal(sun.isNight(shift(sunrise, -1000), sunrise, sunset), true);
  });

  test('polar day is day and polar night is night', () => {
    assert.equal(sun.isNightFor({ polar: sun.POLAR_DAY }), false);
    assert.equal(sun.isNightFor({ polar: sun.POLAR_NIGHT }), true);
  });
});

describe('provider chain', () => {
  const iso = '2026-07-24';
  const good = {
    sunrise: new Date('2026-07-24T02:51:04Z'),
    sunset: new Date('2026-07-24T17:30:11Z'),
  };
  const provider = (name, impl) => ({ name, fetch: impl });

  test('the first healthy provider wins', async () => {
    const result = await sun.fetchSunTimesOnline(ISTANBUL.latitude, ISTANBUL.longitude, ISTANBUL.timeZone, iso, {
      providers: [provider('primary', async () => good), provider('backup', async () => good)],
    });
    assert.equal(result.provider, 'primary');
  });

  test('falls through to the backup when the first fails', async () => {
    const result = await sun.fetchSunTimesOnline(ISTANBUL.latitude, ISTANBUL.longitude, ISTANBUL.timeZone, iso, {
      providers: [
        provider('dead', async () => {
          throw new Error('simulated outage');
        }),
        provider('backup', async () => good),
      ],
    });
    assert.equal(result.provider, 'backup');
  });

  test('a non-OSError failure does not escape', async () => {
    // http.client-style errors are not OSErrors; in the Python version this
    // class of failure escaped the handler and killed the run.
    class WeirdError extends Error {}
    await assert.rejects(
      () =>
        sun.fetchSunTimesOnline(ISTANBUL.latitude, ISTANBUL.longitude, ISTANBUL.timeZone, iso, {
          providers: [
            provider('weird', async () => {
              throw new WeirdError('truncated response');
            }),
          ],
        }),
      /truncated response/
    );
  });

  test('epoch placeholder timestamps are rejected', async () => {
    await assert.rejects(
      () =>
        sun.fetchSunTimesOnline(ISTANBUL.latitude, ISTANBUL.longitude, ISTANBUL.timeZone, iso, {
          providers: [
            provider('epoch', async () => ({
              sunrise: new Date('1970-01-01T00:00:01Z'),
              sunset: new Date('1970-01-01T00:00:02Z'),
            })),
          ],
        }),
      /not on 2026-07-24|sunset is not after/
    );
  });

  test('a midnight-to-midnight span is rejected as polar', async () => {
    await assert.rejects(
      () =>
        sun.fetchSunTimesOnline(ISTANBUL.latitude, ISTANBUL.longitude, ISTANBUL.timeZone, iso, {
          providers: [
            provider('polar', async () => ({
              sunrise: new Date('2026-07-24T00:00:00Z'),
              sunset: new Date('2026-07-25T00:00:00Z'),
            })),
          ],
        }),
      /degenerate day length/
    );
  });

  test('a reversed span is rejected', async () => {
    await assert.rejects(
      () =>
        sun.fetchSunTimesOnline(ISTANBUL.latitude, ISTANBUL.longitude, ISTANBUL.timeZone, iso, {
          providers: [provider('reversed', async () => ({ sunrise: good.sunset, sunset: good.sunrise }))],
        }),
      /sunset is not after sunrise/
    );
  });
});

describe('daily cache', () => {
  const iso = '2026-07-24';
  const sunrise = new Date('2026-07-24T02:51:04Z');
  const sunset = new Date('2026-07-24T17:30:11Z');

  test('round trips for the same day and location', () => {
    const file = tmpFile('suncache.json');
    sun.writeSunCache(file, ISTANBUL.latitude, ISTANBUL.longitude, ISTANBUL.timeZone, iso, sunrise, sunset, 'unit-test');
    const cached = sun.readSunCache(file, ISTANBUL.latitude, ISTANBUL.longitude, ISTANBUL.timeZone, iso);
    assert.ok(cached);
    assert.equal(cached.provider, 'unit-test');
    assert.equal(cached.sunrise.toISOString(), sunrise.toISOString());
  });

  test('misses on another day', () => {
    const file = tmpFile('suncache.json');
    sun.writeSunCache(file, ISTANBUL.latitude, ISTANBUL.longitude, ISTANBUL.timeZone, iso, sunrise, sunset, 'x');
    assert.equal(sun.readSunCache(file, ISTANBUL.latitude, ISTANBUL.longitude, ISTANBUL.timeZone, '2026-07-25'), null);
  });

  test('misses when the location moved', () => {
    const file = tmpFile('suncache.json');
    sun.writeSunCache(file, ISTANBUL.latitude, ISTANBUL.longitude, ISTANBUL.timeZone, iso, sunrise, sunset, 'x');
    assert.equal(sun.readSunCache(file, 48.85, 2.35, 'Europe/Paris', iso), null);
  });

  test('a corrupt cache file is ignored rather than fatal', () => {
    const file = tmpFile('suncache.json');
    fs.writeFileSync(file, '{ not json', 'utf8');
    assert.equal(sun.readSunCache(file, ISTANBUL.latitude, ISTANBUL.longitude, ISTANBUL.timeZone, iso), null);
  });
});

describe('resolver', () => {
  const exploding = [
    {
      name: 'must-not-run',
      fetch: async () => {
        throw new Error('the network was used when it should not have been');
      },
    },
  ];

  test('source=local never touches the network', async () => {
    const result = await sun.resolveSunTimes({
      ...ISTANBUL,
      source: sun.SOURCE_LOCAL,
      providers: exploding,
      now: new Date('2026-07-24T11:00:00Z'),
    });
    assert.equal(result.source, 'local computation');
    assert.ok(result.sunrise instanceof Date);
  });

  test('falls back to the local computation when every provider dies', async () => {
    const result = await sun.resolveSunTimes({
      ...ISTANBUL,
      source: sun.SOURCE_ONLINE,
      providers: exploding,
      cachePath: tmpFile('suncache.json'),
      now: new Date('2026-07-24T11:00:00Z'),
    });
    assert.equal(result.source, 'local computation');
    assert.ok(result.sunset > result.sunrise);
  });

  test('a warm cache short circuits the providers', async () => {
    const file = tmpFile('suncache.json');
    const now = new Date('2026-07-24T11:00:00Z');
    sun.writeSunCache(
      file,
      ISTANBUL.latitude,
      ISTANBUL.longitude,
      ISTANBUL.timeZone,
      '2026-07-24',
      new Date('2026-07-24T02:51:04Z'),
      new Date('2026-07-24T17:30:11Z'),
      'cached-provider'
    );
    const result = await sun.resolveSunTimes({
      ...ISTANBUL,
      source: sun.SOURCE_AUTO,
      providers: exploding,
      cachePath: file,
      now,
    });
    assert.equal(result.source, 'cache (cached-provider)');
  });

  test('refresh bypasses the cache', async () => {
    const file = tmpFile('suncache.json');
    const now = new Date('2026-07-24T11:00:00Z');
    sun.writeSunCache(
      file,
      ISTANBUL.latitude,
      ISTANBUL.longitude,
      ISTANBUL.timeZone,
      '2026-07-24',
      new Date('2026-07-24T02:51:04Z'),
      new Date('2026-07-24T17:30:11Z'),
      'stale'
    );
    const result = await sun.resolveSunTimes({
      ...ISTANBUL,
      source: sun.SOURCE_AUTO,
      providers: [{ name: 'fresh', fetch: async () => ({
        sunrise: new Date('2026-07-24T02:52:00Z'),
        sunset: new Date('2026-07-24T17:31:00Z'),
      }) }],
      cachePath: file,
      refresh: true,
      now,
    });
    assert.equal(result.source, 'online (fresh)');
  });

  test('polar days come back flagged rather than as bogus times', async () => {
    const result = await sun.resolveSunTimes({
      latitude: 78.2232,
      longitude: 15.6267,
      timeZone: 'Arctic/Longyearbyen',
      source: sun.SOURCE_LOCAL,
      now: new Date('2026-07-24T11:00:00Z'),
    });
    assert.equal(result.polar, sun.POLAR_DAY);
    assert.equal(result.sunrise, null);
    assert.equal(sun.isNightFor(result), false);
  });
});
