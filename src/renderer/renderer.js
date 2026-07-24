'use strict';
/* Renderer: sandboxed, talks to the main process only through window.api. */

const $ = (id) => document.getElementById(id);

let config = null;
let paths = null;
let saveTimer = null;

// --------------------------------------------------------------------------
// Formatting
// --------------------------------------------------------------------------

function formatTime(iso, timeZone) {
  if (!iso) return '--:--';
  try {
    return new Intl.DateTimeFormat('en-GB', {
      timeZone,
      hour: '2-digit',
      minute: '2-digit',
      hour12: false,
    }).format(new Date(iso));
  } catch {
    return '--:--';
  }
}

function formatClock(iso) {
  try {
    return new Date(iso).toLocaleTimeString('en-GB', { hour12: false });
  } catch {
    return '';
  }
}

// --------------------------------------------------------------------------
// Status
// --------------------------------------------------------------------------

function renderStatus(status) {
  const zone = config?.timeZone || 'UTC';
  const dot = $('statusDot');
  const period = $('statusPeriod');
  const action = $('statusAction');

  dot.className = 'status-dot';

  if (!config?.enabled) {
    period.textContent = 'Paused';
    action.textContent = 'Scheduling is off — the keyboard is left alone.';
  } else if (status.deviceError) {
    dot.classList.add('error');
    period.textContent = status.asleep ? 'Keyboard asleep' : 'No keyboard';
    action.textContent = status.deviceError;
  } else if (!status.period) {
    period.textContent = 'Starting…';
    action.textContent = 'Reading sun times…';
  } else {
    dot.classList.add(status.period);
    period.textContent = status.period === 'night' ? 'Night' : 'Day';
    action.textContent = status.polar
      ? `${status.polar} — backlight ${status.actionLabel || '?'}`
      : `Backlight ${status.actionLabel || '?'}`;
  }

  $('statusSunrise').textContent = formatTime(status.sunrise, zone);
  $('statusSunset').textContent = formatTime(status.sunset, zone);
  $('statusSource').textContent = status.sunSource || '—';
  $('statusSource').title = status.sunSource || '';

  const device = status.device || (status.asleep ? 'paired, asleep' : '—');
  $('statusDevice').textContent = device;
  $('statusDevice').title = device;

  $('toggleEnabled').checked = Boolean(config?.enabled);
}

// --------------------------------------------------------------------------
// Log
// --------------------------------------------------------------------------

const logEl = () => $('logOut');

function appendLog(entry) {
  const line = document.createElement('div');
  line.className = entry.level;

  const time = document.createElement('time');
  time.textContent = `${formatClock(entry.time)}  `;
  line.append(time, document.createTextNode(entry.message));

  const pane = logEl();
  pane.append(line);
  while (pane.childElementCount > 200) pane.firstElementChild.remove();
  pane.scrollTop = pane.scrollHeight;
}

// --------------------------------------------------------------------------
// Form <-> config
// --------------------------------------------------------------------------

const FIELDS = {
  latitude: { el: 'latitude', type: 'number' },
  longitude: { el: 'longitude', type: 'number' },
  timeZone: { el: 'timeZone', type: 'text' },
  locationLabel: { el: 'locationLabel', type: 'text' },
  sunSource: { el: 'sunSource', type: 'text' },
  intervalMinutes: { el: 'intervalMinutes', type: 'number' },
  nightMode: { el: 'nightMode', type: 'text' },
  nightLevel: { el: 'nightLevel', type: 'number' },
  dayMode: { el: 'dayMode', type: 'text' },
  dayLevel: { el: 'dayLevel', type: 'number' },
  autoStart: { el: 'autoStart', type: 'bool' },
  startMinimised: { el: 'startMinimised', type: 'bool' },
};

function fillForm(next) {
  config = next;
  for (const [key, { el, type }] of Object.entries(FIELDS)) {
    const node = $(el);
    if (type === 'bool') node.checked = Boolean(config[key]);
    else node.value = config[key];
  }
  $('nightLevelOut').textContent = `${config.nightLevel}%`;
  $('dayLevelOut').textContent = `${config.dayLevel}%`;
  $('btnManual').textContent = `Manual ${config.nightLevel}% now`;
  updateLevelVisibility();
}

function readForm() {
  const patch = {};
  for (const [key, { el, type }] of Object.entries(FIELDS)) {
    const node = $(el);
    if (type === 'bool') patch[key] = node.checked;
    else if (type === 'number') patch[key] = Number(node.value);
    else patch[key] = node.value;
  }
  return patch;
}

function updateLevelVisibility() {
  $('nightLevelWrap').style.visibility = $('nightMode').value === 'manual' ? 'visible' : 'hidden';
  $('dayLevelWrap').style.visibility = $('dayMode').value === 'manual' ? 'visible' : 'hidden';
}

/** Debounced so dragging a slider does not write the file on every frame. */
function scheduleSave() {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(async () => {
    config = await window.api.saveConfig(readForm());
    fillForm(config);
    refreshPreview();
  }, 350);
}

async function refreshPreview() {
  try {
    const preview = await window.api.preview();
    const zone = config.timeZone;
    $('statusSunrise').textContent = formatTime(preview.sunrise, zone);
    $('statusSunset').textContent = formatTime(preview.sunset, zone);
    $('statusSource').textContent = preview.source;
  } catch (err) {
    appendLog({ level: 'error', message: String(err.message || err), time: new Date().toISOString() });
  }
}

// --------------------------------------------------------------------------
// Wiring
// --------------------------------------------------------------------------

function busy(button, promise) {
  const original = button.textContent;
  button.disabled = true;
  return promise
    .catch((err) =>
      appendLog({ level: 'error', message: String(err.message || err), time: new Date().toISOString() })
    )
    .finally(() => {
      button.disabled = false;
      button.textContent = original;
    });
}

function wire() {
  for (const { el } of Object.values(FIELDS)) {
    const node = $(el);
    node.addEventListener('change', scheduleSave);
    if (node.type === 'range' || node.type === 'text' || node.type === 'number') {
      node.addEventListener('input', () => {
        $('nightLevelOut').textContent = `${$('nightLevel').value}%`;
        $('dayLevelOut').textContent = `${$('dayLevel').value}%`;
        updateLevelVisibility();
      });
    }
  }
  $('nightMode').addEventListener('change', updateLevelVisibility);
  $('dayMode').addEventListener('change', updateLevelVisibility);

  $('toggleEnabled').addEventListener('change', async (event) => {
    config = await window.api.setEnabled(event.target.checked);
    renderStatus({ ...lastStatus });
  });

  $('btnRecheck').addEventListener('click', (e) => busy(e.target, window.api.runNow()));
  $('btnAuto').addEventListener('click', (e) => busy(e.target, window.api.override('auto')));
  $('btnOff').addEventListener('click', (e) => busy(e.target, window.api.override('off')));
  $('btnManual').addEventListener('click', (e) => busy(e.target, window.api.override('manual')));

  $('btnLocate').addEventListener('click', (e) =>
    busy(
      e.target,
      window.api.locate().then(async (place) => {
        $('latitude').value = place.latitude.toFixed(4);
        $('longitude').value = place.longitude.toFixed(4);
        if (place.timeZone) $('timeZone').value = place.timeZone;
        if (place.label) $('locationLabel').value = place.label;
        $('locateHint').textContent = `${place.label || 'located'} — via ${place.provider}`;
        config = await window.api.saveConfig(readForm());
        fillForm(config);
        refreshPreview();
      })
    )
  );

  $('btnInspect').addEventListener('click', (e) =>
    busy(
      e.target,
      window.api.inspect().then((result) => {
        const out = $('inspectOut');
        out.hidden = false;
        out.textContent = renderInspect(result);
      })
    )
  );

  $('btnOpenConfig').addEventListener('click', () => window.api.openPath(paths.config));
  $('btnHide').addEventListener('click', () => window.api.hideWindow());
  $('btnQuit').addEventListener('click', () => window.api.quit());
}

function renderAbout(about, versions) {
  $('aboutName').textContent = about.name || 'MX Keys Backlight';
  $('aboutVersion').textContent = `v${versions.app}`;
  $('aboutDescription').textContent = about.description || '';
  $('aboutAuthor').textContent = about.author || '—';
  $('aboutLicense').textContent = about.license || '—';
  $('aboutRuntime').textContent = `Electron ${versions.electron} · Node ${versions.node}`;

  // The main process nulls out placeholder URLs, so a repo that was never
  // configured shows a note instead of a dead link.
  const repoButton = $('btnRepo');
  const issuesButton = $('btnIssues');

  if (about.repository) {
    repoButton.hidden = false;
    repoButton.title = about.repository;
    repoButton.addEventListener('click', () => window.api.openExternal(about.repository));
  } else {
    $('repoHint').textContent = 'No repository configured yet.';
  }

  if (about.issues) {
    issuesButton.hidden = false;
    issuesButton.title = about.issues;
    issuesButton.addEventListener('click', () => window.api.openExternal(about.issues));
  }
}

function renderInspect(result) {
  const lines = [];
  if (!result.found) {
    lines.push(result.asleep
      ? 'A receiver reports a paired but unreachable slot: the keyboard is'
      : 'No BACKLIGHT2 capable Logitech device was found.');
    if (result.asleep) lines.push('almost certainly asleep or switched off. Press a key and scan again.');
    lines.push('');
  } else {
    lines.push(`Device        : ${result.device}`);
    lines.push(`Device index  : 0x${result.devIdx.toString(16).padStart(2, '0')}`);
    lines.push(`BACKLIGHT2 idx: 0x${result.featIdx.toString(16).padStart(2, '0')}`);
    lines.push('');
    const s = result.state;
    lines.push(`enabled      : ${s.enabled} (${s.enabled ? 'on' : 'off'})`);
    lines.push(`mode         : ${s.mode} (${s.modeName})`);
    lines.push(`level        : ${s.level}`);
    lines.push(`options raw  : 0x${s.optionsRaw.toString(16).padStart(2, '0')}`);
    lines.push(`supported    : 0x${s.supported.toString(16).padStart(2, '0')} (auto=${s.autoSupported} perm=${s.permSupported})`);
    lines.push(`effects      : 0x${s.effects.toString(16).padStart(4, '0')}`);
    lines.push(`dho/dhi/dpow : ${s.dho} / ${s.dhi} / ${s.dpow} s`);
    lines.push('');
  }
  lines.push('Probe log');
  for (const entry of result.report) {
    const idx = entry.devIdx == null ? '  --' : `0x${entry.devIdx.toString(16).padStart(2, '0')}`;
    lines.push(`  ${idx}  ${entry.device}  ->  ${entry.reason}`);
  }
  return lines.join('\n');
}

// --------------------------------------------------------------------------
// Boot
// --------------------------------------------------------------------------

let lastStatus = {};

async function boot() {
  const data = await window.api.bootstrap();
  paths = data.paths;
  fillForm(data.config);
  lastStatus = data.status;
  renderStatus(data.status);
  for (const entry of data.logs) appendLog(entry);

  renderAbout(data.about, data.versions);

  $('versions').textContent = `v${data.versions.app} · Electron ${data.versions.electron} · Node ${data.versions.node}`;
  $('autoStartHint').textContent = data.packaged
    ? 'Registered as a Windows login item.'
    : 'Ignored while running from source — only a packaged build registers itself.';

  wire();

  window.api.onStatus((status) => {
    lastStatus = status;
    renderStatus(status);
  });
  window.api.onLog(appendLog);
  window.api.onConfig((next) => fillForm(next));
}

boot().catch((err) => {
  document.body.textContent = `Failed to start: ${err.message || err}`;
});
