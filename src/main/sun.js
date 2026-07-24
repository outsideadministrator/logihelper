'use strict';
/**
 * sun.js -- sunrise/sunset with an online-first, offline-safe resolver.
 *
 * Order: today's cache -> internet -> local computation.
 *
 *   * api.sunrise-sunset.org  (primary)
 *   * api.open-meteo.com      (backup; forecast endpoint, today only)
 *   * NOAA sunrise equation   (local, no network, no dependency)
 *
 * The local path replaces the Python version's `astral` dependency. It is the
 * standard sunrise equation, accurate to a minute or two -- far below the
 * scheduler's check interval -- and it answers the polar cases exactly:
 * |cos w0| > 1 means the sun never crosses the horizon that day.
 */

const fs = require('node:fs');
const path = require('node:path');

const DEG = Math.PI / 180;
const OBLIQUITY = 23.4397;
const HORIZON = -0.833; // standard solar disc + refraction correction

const SOURCE_AUTO = 'auto';
const SOURCE_ONLINE = 'online';
const SOURCE_LOCAL = 'local';
const SOURCES = [SOURCE_AUTO, SOURCE_ONLINE, SOURCE_LOCAL];

const DEFAULT_NET_TIMEOUT_MS = 5000;
const USER_AGENT = 'mxkeys-backlight/1.0 (electron)';

const POLAR_DAY = 'polar-day';
const POLAR_NIGHT = 'polar-night';

class PolarError extends Error {
  constructor(kind) {
    super(kind === POLAR_DAY ? 'midnight sun: the sun does not set today' : 'polar night: the sun does not rise today');
    this.name = 'PolarError';
    this.kind = kind;
  }
}

// --------------------------------------------------------------------------
// Timezone helpers
// --------------------------------------------------------------------------

/** "2026-07-24" for the given instant in the given IANA zone. */
function localDateISO(date, timeZone) {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(date);
}

function parseISODate(iso) {
  const [year, month, day] = iso.split('-').map(Number);
  return { year, month, day };
}

/** "20:30:11" for the given instant in the given zone. */
function formatTimeInZone(date, timeZone) {
  return new Intl.DateTimeFormat('en-GB', {
    timeZone,
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hour12: false,
  }).format(date);
}

function formatShortTimeInZone(date, timeZone) {
  return new Intl.DateTimeFormat('en-GB', {
    timeZone,
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  }).format(date);
}

function isValidTimeZone(timeZone) {
  try {
    new Intl.DateTimeFormat('en-CA', { timeZone });
    return true;
  } catch {
    return false;
  }
}

// --------------------------------------------------------------------------
// Local computation -- NOAA sunrise equation
// --------------------------------------------------------------------------

/** Julian day number at 00:00 UT for a Gregorian calendar date. */
function julianDayNumber(year, month, day) {
  let y = year;
  let m = month;
  if (m <= 2) {
    y -= 1;
    m += 12;
  }
  const a = Math.floor(y / 100);
  const b = 2 - a + Math.floor(a / 4);
  return Math.floor(365.25 * (y + 4716)) + Math.floor(30.6001 * (m + 1)) + day + b - 1524.5;
}

function julianToDate(julian) {
  return new Date((julian - 2440587.5) * 86400000);
}

/**
 * Sunrise/sunset for a calendar date at a location.
 * Throws PolarError when the sun does not cross the horizon that day.
 */
function computeSunTimes(latitude, longitude, { year, month, day }) {
  const jdate = julianDayNumber(year, month, day);
  const n = Math.ceil(jdate - 2451545.0 + 0.0008);

  // Mean solar noon. Longitude is east-positive here, the equation wants west.
  const jStar = n + 0.0009 - longitude / 360;

  const meanAnomaly = (357.5291 + 0.98560028 * jStar) % 360;
  const centre =
    1.9148 * Math.sin(meanAnomaly * DEG) +
    0.02 * Math.sin(2 * meanAnomaly * DEG) +
    0.0003 * Math.sin(3 * meanAnomaly * DEG);
  const eclipticLongitude = (meanAnomaly + centre + 180 + 102.9372) % 360;

  const jTransit =
    2451545.0 +
    jStar +
    0.0053 * Math.sin(meanAnomaly * DEG) -
    0.0069 * Math.sin(2 * eclipticLongitude * DEG);

  const sinDeclination = Math.sin(eclipticLongitude * DEG) * Math.sin(OBLIQUITY * DEG);
  const declination = Math.asin(sinDeclination);

  const cosHourAngle =
    (Math.sin(HORIZON * DEG) - Math.sin(latitude * DEG) * sinDeclination) /
    (Math.cos(latitude * DEG) * Math.cos(declination));

  if (cosHourAngle < -1) throw new PolarError(POLAR_DAY);
  if (cosHourAngle > 1) throw new PolarError(POLAR_NIGHT);

  const hourAngle = Math.acos(cosHourAngle) / DEG;
  return {
    sunrise: julianToDate(jTransit - hourAngle / 360),
    sunset: julianToDate(jTransit + hourAngle / 360),
    transit: julianToDate(jTransit),
  };
}

// --------------------------------------------------------------------------
// Online providers
// --------------------------------------------------------------------------

async function getJSON(url, timeoutMs) {
  const response = await fetch(url, {
    signal: AbortSignal.timeout(timeoutMs),
    headers: { 'User-Agent': USER_AGENT, Accept: 'application/json' },
  });
  if (!response.ok) throw new Error(`HTTP ${response.status} ${response.statusText}`);
  return response.json();
}

/** api.sunrise-sunset.org -- UTC timestamps when formatted=0. */
async function fetchSunriseSunsetOrg(latitude, longitude, timeZone, isoDate, timeoutMs) {
  const url =
    'https://api.sunrise-sunset.org/json' +
    `?lat=${latitude.toFixed(6)}&lng=${longitude.toFixed(6)}&date=${isoDate}&formatted=0`;
  const payload = await getJSON(url, timeoutMs);

  if (String(payload.status || '').toUpperCase() !== 'OK') {
    throw new Error(`provider status=${payload.status}`);
  }
  const results = payload.results || {};
  if (!results.sunrise || !results.sunset) throw new Error('provider returned no sunrise/sunset');

  return { sunrise: new Date(results.sunrise), sunset: new Date(results.sunset) };
}

/**
 * api.open-meteo.com -- naive local times for the requested timezone.
 *
 * This is the forecast endpoint, so it only covers roughly a fortnight around
 * today. Fine here (we only ever ask for today) but it cannot answer
 * historical dates -- it replies HTTP 400 instead.
 */
async function fetchOpenMeteo(latitude, longitude, timeZone, isoDate, timeoutMs) {
  const url =
    'https://api.open-meteo.com/v1/forecast' +
    `?latitude=${latitude.toFixed(6)}&longitude=${longitude.toFixed(6)}` +
    '&daily=sunrise,sunset' +
    `&timezone=${encodeURIComponent(timeZone)}&start_date=${isoDate}&end_date=${isoDate}` +
    '&timeformat=unixtime';
  const payload = await getJSON(url, timeoutMs);

  const daily = payload.daily || {};
  const sunrise = (daily.sunrise || [])[0];
  const sunset = (daily.sunset || [])[0];
  if (sunrise == null || sunset == null) throw new Error('provider returned no sunrise/sunset');

  // With timeformat=unixtime the values are UTC epoch seconds, which sidesteps
  // having to reconstruct the zone offset from a naive local string.
  return { sunrise: new Date(sunrise * 1000), sunset: new Date(sunset * 1000) };
}

const PROVIDERS = [
  { name: 'sunrise-sunset.org', fetch: fetchSunriseSunsetOrg },
  { name: 'open-meteo.com', fetch: fetchOpenMeteo },
];

/**
 * Ask the online providers in order. Resolves with
 * { sunrise, sunset, provider } or throws with every failure joined.
 */
async function fetchSunTimesOnline(latitude, longitude, timeZone, isoDate, {
  timeoutMs = DEFAULT_NET_TIMEOUT_MS,
  providers = PROVIDERS,
  logger,
} = {}) {
  const failures = [];
  const target = parseISODate(isoDate);
  const targetUTC = Date.UTC(target.year, target.month - 1, target.day);

  for (const provider of providers) {
    let sunrise;
    let sunset;
    try {
      ({ sunrise, sunset } = await provider.fetch(latitude, longitude, timeZone, isoDate, timeoutMs));
    } catch (err) {
      // Deliberately broad: no network, DNS, TLS, a truncated response, a
      // changed API shape -- none of it is worth failing over when there is a
      // working local fallback behind us.
      failures.push(`${provider.name}: ${(err && err.message) || err}`);
      if (logger) logger.debug?.(`sun provider ${provider.name} failed: ${(err && err.message) || err}`);
      continue;
    }

    if (!(sunrise instanceof Date) || Number.isNaN(sunrise.valueOf()) ||
        !(sunset instanceof Date) || Number.isNaN(sunset.valueOf())) {
      failures.push(`${provider.name}: unparseable timestamps`);
      continue;
    }
    if (sunset <= sunrise) {
      failures.push(`${provider.name}: sunset is not after sunrise`);
      continue;
    }

    // Inside the polar circles sunrise-sunset.org answers status=OK with
    // placeholder epoch timestamps instead of an error.
    const offBy = Math.abs(Date.UTC(sunrise.getUTCFullYear(), sunrise.getUTCMonth(), sunrise.getUTCDate()) - targetUTC);
    if (offBy > 36 * 3600 * 1000) {
      failures.push(`${provider.name}: timestamps are not on ${isoDate}`);
      continue;
    }

    // Degenerate spans are how the providers encode "no real sunrise/sunset
    // today": open-meteo reports midnight-to-midnight during the midnight sun
    // and a zero-length span during polar night. Both would sail through
    // isNight() and be right only by accident of convention, so hand these to
    // the local computation, which settles the question exactly.
    const dayLengthSeconds = (sunset - sunrise) / 1000;
    if (dayLengthSeconds < 60 || dayLengthSeconds > 86340) {
      failures.push(`${provider.name}: degenerate day length ${Math.round(dayLengthSeconds)}s (polar day/night)`);
      continue;
    }

    return { sunrise, sunset, provider: provider.name };
  }

  throw new Error(failures.join('; ') || 'no providers configured');
}

// --------------------------------------------------------------------------
// Daily cache
//
// The scheduler re-evaluates every few minutes. Without this that would be
// hundreds of API calls a day for two numbers that change once a day.
// --------------------------------------------------------------------------

function cacheIdentity(latitude, longitude, timeZone, isoDate) {
  return {
    date: isoDate,
    lat: Math.round(latitude * 1e4) / 1e4,
    lon: Math.round(longitude * 1e4) / 1e4,
    tz: timeZone,
  };
}

function readSunCache(cachePath, latitude, longitude, timeZone, isoDate) {
  let payload;
  try {
    payload = JSON.parse(fs.readFileSync(cachePath, 'utf8'));
  } catch {
    return null;
  }
  const identity = cacheIdentity(latitude, longitude, timeZone, isoDate);
  for (const [key, value] of Object.entries(identity)) {
    if (payload[key] !== value) return null; // different day or the location moved
  }
  const sunrise = new Date(payload.sunrise);
  const sunset = new Date(payload.sunset);
  if (Number.isNaN(sunrise.valueOf()) || Number.isNaN(sunset.valueOf())) return null;
  return { sunrise, sunset, provider: String(payload.provider || 'unknown') };
}

function writeSunCache(cachePath, latitude, longitude, timeZone, isoDate, sunrise, sunset, provider) {
  const payload = {
    ...cacheIdentity(latitude, longitude, timeZone, isoDate),
    sunrise: sunrise.toISOString(),
    sunset: sunset.toISOString(),
    provider,
  };
  try {
    fs.mkdirSync(path.dirname(cachePath), { recursive: true });
    fs.writeFileSync(cachePath, `${JSON.stringify(payload, null, 2)}\n`, 'utf8');
  } catch {
    /* a missing cache only costs an extra request */
  }
}

// --------------------------------------------------------------------------
// Resolver
// --------------------------------------------------------------------------

/**
 * Today's sun times, preferring the internet.
 *
 * Resolves with { sunrise, sunset, source, polar, date }. `polar` is null on a
 * normal day, or 'polar-day' / 'polar-night' when the sun never crosses the
 * horizon -- in which case sunrise/sunset are null and the caller should use
 * `polar` to decide.
 *
 * `source: 'local'` never touches the network. Even `source: 'online'` falls
 * back to the local computation rather than leaving the backlight unmanaged.
 */
async function resolveSunTimes({
  latitude,
  longitude,
  timeZone,
  source = SOURCE_AUTO,
  timeoutMs = DEFAULT_NET_TIMEOUT_MS,
  refresh = false,
  cachePath = null,
  now = new Date(),
  providers = PROVIDERS,
  logger = null,
}) {
  const isoDate = localDateISO(now, timeZone);

  if (source !== SOURCE_LOCAL) {
    if (!refresh && cachePath) {
      const cached = readSunCache(cachePath, latitude, longitude, timeZone, isoDate);
      if (cached) {
        return {
          sunrise: cached.sunrise,
          sunset: cached.sunset,
          source: `cache (${cached.provider})`,
          polar: null,
          date: isoDate,
        };
      }
    }

    try {
      const online = await fetchSunTimesOnline(latitude, longitude, timeZone, isoDate, {
        timeoutMs,
        providers,
        logger,
      });
      if (cachePath) {
        writeSunCache(cachePath, latitude, longitude, timeZone, isoDate, online.sunrise, online.sunset, online.provider);
      }
      return {
        sunrise: online.sunrise,
        sunset: online.sunset,
        source: `online (${online.provider})`,
        polar: null,
        date: isoDate,
      };
    } catch (err) {
      const message = `online sun lookup failed (${(err && err.message) || err}) -- computing locally instead`;
      if (logger) (source === SOURCE_ONLINE ? logger.warn : logger.info)?.call(logger, message);
    }
  }

  try {
    const local = computeSunTimes(latitude, longitude, parseISODate(isoDate));
    return {
      sunrise: local.sunrise,
      sunset: local.sunset,
      source: 'local computation',
      polar: null,
      date: isoDate,
    };
  } catch (err) {
    if (err instanceof PolarError) {
      return { sunrise: null, sunset: null, source: 'local computation', polar: err.kind, date: isoDate };
    }
    throw err;
  }
}

/** True before sunrise or at/after sunset. */
function isNight(now, sunrise, sunset) {
  return now < sunrise || now >= sunset;
}

/** Day/night for a resolver result, polar cases included. */
function isNightFor(times, now = new Date()) {
  if (times.polar === POLAR_DAY) return false;
  if (times.polar === POLAR_NIGHT) return true;
  return isNight(now, times.sunrise, times.sunset);
}

module.exports = {
  SOURCE_AUTO,
  SOURCE_ONLINE,
  SOURCE_LOCAL,
  SOURCES,
  POLAR_DAY,
  POLAR_NIGHT,
  DEFAULT_NET_TIMEOUT_MS,
  PROVIDERS,
  PolarError,
  localDateISO,
  parseISODate,
  formatTimeInZone,
  formatShortTimeInZone,
  isValidTimeZone,
  julianDayNumber,
  computeSunTimes,
  fetchSunriseSunsetOrg,
  fetchOpenMeteo,
  fetchSunTimesOnline,
  readSunCache,
  writeSunCache,
  resolveSunTimes,
  isNight,
  isNightFor,
};
