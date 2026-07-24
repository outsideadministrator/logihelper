'use strict';
/**
 * Live network checks -- these hit the real APIs.
 *
 * Skipped unless MXKEYS_LIVE=1 so the normal suite stays offline-safe.
 *
 *   MXKEYS_LIVE=1 node --test test/
 */

const { test, describe } = require('node:test');
const assert = require('node:assert');

const sun = require('../src/main/sun');

const LIVE = process.env.MXKEYS_LIVE === '1';
const options = { skip: LIVE ? false : 'set MXKEYS_LIVE=1 to run live network tests' };

const ISTANBUL = { latitude: 41.0082, longitude: 28.9784, timeZone: 'Europe/Istanbul' };
const minutesBetween = (a, b) => Math.abs(a - b) / 60000;

describe('live providers', () => {
  test('every provider answers for today', options, async () => {
    const iso = sun.localDateISO(new Date(), ISTANBUL.timeZone);
    const results = [];

    for (const provider of sun.PROVIDERS) {
      const { sunrise, sunset } = await provider.fetch(
        ISTANBUL.latitude,
        ISTANBUL.longitude,
        ISTANBUL.timeZone,
        iso,
        8000
      );
      assert.ok(sunrise instanceof Date && !Number.isNaN(sunrise.valueOf()), `${provider.name}: bad sunrise`);
      assert.ok(sunset > sunrise, `${provider.name}: sunset must follow sunrise`);
      const hours = (sunset - sunrise) / 3600000;
      assert.ok(hours > 4 && hours < 20, `${provider.name}: implausible day length ${hours.toFixed(2)}h`);
      results.push({ name: provider.name, sunrise, sunset });
      console.log(
        `    ${provider.name.padEnd(20)} sunrise=${sun.formatTimeInZone(sunrise, ISTANBUL.timeZone)}` +
          `  sunset=${sun.formatTimeInZone(sunset, ISTANBUL.timeZone)}`
      );
    }

    if (results.length === 2) {
      const delta = minutesBetween(results[0].sunset, results[1].sunset);
      assert.ok(delta < 5, `providers disagree on sunset by ${delta.toFixed(1)} min`);
    }
  });

  test('the local computation agrees with the online answer', options, async () => {
    const iso = sun.localDateISO(new Date(), ISTANBUL.timeZone);
    const online = await sun.fetchSunTimesOnline(
      ISTANBUL.latitude,
      ISTANBUL.longitude,
      ISTANBUL.timeZone,
      iso,
      { timeoutMs: 8000 }
    );
    const local = sun.computeSunTimes(ISTANBUL.latitude, ISTANBUL.longitude, sun.parseISODate(iso));

    const riseDelta = minutesBetween(online.sunrise, local.sunrise);
    const setDelta = minutesBetween(online.sunset, local.sunset);
    console.log(
      `    online(${online.provider}) vs local: sunrise ${riseDelta.toFixed(1)} min, sunset ${setDelta.toFixed(1)} min`
    );
    assert.ok(riseDelta < 5, `sunrise differs by ${riseDelta.toFixed(1)} min`);
    assert.ok(setDelta < 5, `sunset differs by ${setDelta.toFixed(1)} min`);
  });

  test('the resolver reports an online source when the network is up', options, async () => {
    const result = await sun.resolveSunTimes({ ...ISTANBUL, refresh: true });
    assert.match(result.source, /^online \(/);
    assert.ok(result.sunset > result.sunrise);
    console.log(`    source=${result.source}`);
  });
});

describe('live geolocation', () => {
  test('the IP lookup returns plausible coordinates', options, async () => {
    const { lookupLocation } = require('../src/main/geo');
    const place = await lookupLocation({ timeoutMs: 8000 });
    assert.ok(Math.abs(place.latitude) <= 90);
    assert.ok(Math.abs(place.longitude) <= 180);
    console.log(
      `    ${place.label || '?'} lat=${place.latitude} lon=${place.longitude} tz=${place.timeZone} via ${place.provider}`
    );
  });
});
