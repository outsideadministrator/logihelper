'use strict';
/**
 * geo.js -- best-effort location lookup from the public IP, so the user does
 * not have to know their coordinates. Purely a convenience: every value it
 * returns lands in an editable form field.
 */

const USER_AGENT = 'mxkeys-backlight/1.0 (electron)';

async function getJSON(url, timeoutMs) {
  const response = await fetch(url, {
    signal: AbortSignal.timeout(timeoutMs),
    headers: { 'User-Agent': USER_AGENT, Accept: 'application/json' },
  });
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  return response.json();
}

async function fromIpapiCo(timeoutMs) {
  const data = await getJSON('https://ipapi.co/json/', timeoutMs);
  if (data.error) throw new Error(String(data.reason || 'lookup failed'));
  if (data.latitude == null || data.longitude == null) throw new Error('no coordinates');
  return {
    latitude: Number(data.latitude),
    longitude: Number(data.longitude),
    timeZone: String(data.timezone || ''),
    label: [data.city, data.country_name].filter(Boolean).join(', '),
    provider: 'ipapi.co',
  };
}

async function fromIpApiCom(timeoutMs) {
  const data = await getJSON('http://ip-api.com/json/?fields=status,message,lat,lon,timezone,city,country', timeoutMs);
  if (data.status !== 'success') throw new Error(String(data.message || 'lookup failed'));
  return {
    latitude: Number(data.lat),
    longitude: Number(data.lon),
    timeZone: String(data.timezone || ''),
    label: [data.city, data.country].filter(Boolean).join(', '),
    provider: 'ip-api.com',
  };
}

const PROVIDERS = [fromIpapiCo, fromIpApiCom];

/** Resolves with { latitude, longitude, timeZone, label, provider }. */
async function lookupLocation({ timeoutMs = 6000, providers = PROVIDERS } = {}) {
  const failures = [];
  for (const provider of providers) {
    try {
      const result = await provider(timeoutMs);
      if (
        Number.isFinite(result.latitude) &&
        Number.isFinite(result.longitude) &&
        Math.abs(result.latitude) <= 90 &&
        Math.abs(result.longitude) <= 180
      ) {
        return result;
      }
      failures.push(`${provider.name}: implausible coordinates`);
    } catch (err) {
      failures.push(`${provider.name}: ${(err && err.message) || err}`);
    }
  }
  throw new Error(failures.join('; ') || 'no providers');
}

module.exports = { lookupLocation, PROVIDERS };
