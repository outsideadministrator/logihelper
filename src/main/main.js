'use strict';
/**
 * main.js -- Electron main process: tray, settings window, IPC.
 *
 * All the domain logic lives in scheduler.js / hidpp.js / sun.js, which know
 * nothing about Electron. This file only wires them to the UI.
 */

const path = require('node:path');
const { app, BrowserWindow, Tray, Menu, nativeImage, ipcMain, shell, dialog } = require('electron');

const { ConfigStore } = require('./config');
const { Scheduler } = require('./scheduler');
const { lookupLocation } = require('./geo');
const sun = require('./sun');

const ASSETS = path.join(__dirname, '..', '..', 'assets');
const START_HIDDEN = process.argv.includes('--hidden');

/**
 * Headless self check: boot everything, load the renderer, report anything
 * that went wrong and exit. Keeps "does it actually start?" verifiable without
 * a human watching a window.
 *
 *   npx electron . --smoke-test
 */
const SMOKE_TEST = process.argv.includes('--smoke-test');

let configStore = null;
let scheduler = null;
let tray = null;
let settingsWindow = null;
let quitting = false;

// --------------------------------------------------------------------------
// Single instance
// --------------------------------------------------------------------------

if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on('second-instance', () => showSettings());
  bootstrap();
}

function bootstrap() {
  app.setAppUserModelId('dev.logihelper.mxkeys-backlight');

  app.whenReady().then(async () => {
    configStore = new ConfigStore(app.getPath('userData'));
    // Materialise the file on first run so it is there to inspect and edit,
    // rather than only appearing once something is changed in the UI.
    const config = configStore.save(configStore.load());

    scheduler = new Scheduler({
      getConfig: () => configStore.data,
      userDataDir: app.getPath('userData'),
    });

    scheduler.on('status', (status) => {
      updateTray(status);
      send('status', status);
    });
    scheduler.on('log', (entry) => send('log', entry));

    createTray();
    applyAutoStart(config.autoStart, config.startMinimised);

    if (SMOKE_TEST) {
      await runSmokeTest();
      return;
    }

    scheduler.start();

    if (!config.startMinimised && !START_HIDDEN) showSettings();
  });

  // Tray apps must survive the last window closing.
  app.on('window-all-closed', (event) => event?.preventDefault?.());

  app.on('before-quit', () => {
    quitting = true;
    scheduler?.stop();
  });
}

// --------------------------------------------------------------------------
// Tray
// --------------------------------------------------------------------------

function trayImage(idle) {
  const file = path.join(ASSETS, idle ? 'tray-idle.png' : 'tray.png');
  const image = nativeImage.createFromPath(file);
  return process.platform === 'win32' ? image.resize({ width: 16, height: 16 }) : image;
}

function createTray() {
  tray = new Tray(trayImage(true));
  tray.setToolTip('MX Keys Backlight');
  tray.on('click', () => showSettings());
  tray.on('double-click', () => showSettings());
  updateTray(scheduler.status);
}

function describeStatus(status) {
  const config = configStore.data;
  if (!config.enabled) return 'Paused';
  if (status.deviceError) return status.asleep ? 'Keyboard asleep' : 'No keyboard';
  if (!status.period) return 'Starting...';
  const period = status.period === 'night' ? 'NIGHT' : 'DAY';
  return `${period} - ${status.actionLabel || '?'}`;
}

function updateTray(status) {
  if (!tray) return;
  const config = configStore.data;
  const idle = !config.enabled || Boolean(status.deviceError);

  tray.setImage(trayImage(idle));

  const zone = config.timeZone;
  const sunriseText = status.sunrise ? sun.formatShortTimeInZone(new Date(status.sunrise), zone) : '--:--';
  const sunsetText = status.sunset ? sun.formatShortTimeInZone(new Date(status.sunset), zone) : '--:--';

  tray.setToolTip(`MX Keys Backlight\n${describeStatus(status)}\nSunrise ${sunriseText} | Sunset ${sunsetText}`);

  const menu = Menu.buildFromTemplate([
    { label: `MX Keys Backlight`, enabled: false },
    { label: `  ${describeStatus(status)}`, enabled: false },
    {
      label: status.polar
        ? `  ${status.polar}`
        : `  Sunrise ${sunriseText}  |  Sunset ${sunsetText}`,
      enabled: false,
    },
    { type: 'separator' },
    {
      label: 'Scheduling active',
      type: 'checkbox',
      checked: config.enabled,
      click: (item) => setEnabled(item.checked),
    },
    { type: 'separator' },
    { label: 'Set automatic now', click: () => runOverride('auto') },
    { label: 'Turn off now', click: () => runOverride('off') },
    { label: `Set manual ${config.nightLevel}% now`, click: () => runOverride('manual') },
    { type: 'separator' },
    { label: 'Re-check now', click: () => scheduler.tick({ force: true }).catch(reportError) },
    { label: 'Settings...', click: () => showSettings() },
    { type: 'separator' },
    {
      label: 'Quit',
      click: () => {
        quitting = true;
        app.quit();
      },
    },
  ]);
  tray.setContextMenu(menu);
}

function setEnabled(enabled) {
  configStore.save({ enabled });
  scheduler.publish({ enabled });
  send('config', configStore.data);
  if (enabled) scheduler.tick({ force: true }).catch(reportError);
  else scheduler.log('info', 'scheduling paused');
  updateTray(scheduler.status);
}

function runOverride(kind) {
  scheduler.applyManualOverride(kind).catch(reportError);
}

function reportError(err) {
  scheduler?.log('error', (err && err.message) || String(err));
}

// --------------------------------------------------------------------------
// Settings window
// --------------------------------------------------------------------------

function showSettings({ visible = true } = {}) {
  if (settingsWindow) {
    if (!visible) return settingsWindow;
    if (settingsWindow.isMinimized()) settingsWindow.restore();
    settingsWindow.show();
    settingsWindow.focus();
    return settingsWindow;
  }

  settingsWindow = new BrowserWindow({
    width: 820,
    height: 700,
    minWidth: 640,
    minHeight: 520,
    show: false,
    title: 'MX Keys Backlight',
    icon: path.join(ASSETS, 'icon.png'),
    autoHideMenuBar: true,
    backgroundColor: '#111318',
    webPreferences: {
      preload: path.join(__dirname, '..', 'preload', 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });

  settingsWindow.loadFile(path.join(__dirname, '..', 'renderer', 'index.html'));
  if (visible) settingsWindow.once('ready-to-show', () => settingsWindow.show());

  // Closing the window only hides it -- the scheduler keeps running in the tray.
  settingsWindow.on('close', (event) => {
    if (quitting) return;
    event.preventDefault();
    settingsWindow.hide();
  });

  settingsWindow.on('closed', () => {
    settingsWindow = null;
  });

  settingsWindow.webContents.setWindowOpenHandler(({ url }) => {
    shell.openExternal(url);
    return { action: 'deny' };
  });

  return settingsWindow;
}

// --------------------------------------------------------------------------
// Smoke test
// --------------------------------------------------------------------------

async function runSmokeTest() {
  const problems = [];
  const note = (message) => console.log(`[smoke] ${message}`);

  note(`tray created: ${Boolean(tray)}`);
  note(`config: ${configStore.filePath}`);

  // node-hid is a native module. Inside a packaged asar it is the single most
  // likely thing to be missing, and nothing else here would notice, so probe
  // it explicitly. Enumeration only -- no device is opened or written to.
  try {
    const hidpp = require('./hidpp');
    const devices = hidpp.listLogitechDevices();
    const groups = hidpp.candidateGroups(devices);
    note(`node-hid loaded: ${devices.length} Logitech device(s), ${groups.length} HID++ candidate(s)`);
  } catch (err) {
    problems.push(`node-hid failed to load: ${(err && err.message) || err}`);
  }

  const window = showSettings({ visible: false });
  const contents = window.webContents;

  // Electron >= 37 passes a single event object; older versions pass
  // positional arguments. Support both so this check does not silently stop
  // catching renderer errors after an upgrade.
  contents.on('console-message', function onConsoleMessage(...args) {
    const [first, second, third] = args;
    const level = first && typeof first === 'object' && 'level' in first ? first.level : second;
    const message = first && typeof first === 'object' && 'message' in first ? first.message : third;
    const text = `renderer console [${level}]: ${message}`;
    note(text);
    if (String(level) === 'error' || Number(level) === 3) problems.push(text);
  });
  contents.on('preload-error', (_event, file, error) => problems.push(`preload error in ${file}: ${error}`));
  contents.on('did-fail-load', (_event, code, description) => problems.push(`renderer failed to load: ${code} ${description}`));
  contents.on('render-process-gone', (_event, details) => problems.push(`renderer gone: ${details.reason}`));

  await new Promise((resolve) => {
    if (!contents.isLoading()) resolve();
    else contents.once('did-finish-load', resolve);
    setTimeout(resolve, 15000);
  });
  note('renderer loaded');

  // Read-only on purpose: a self check must not reprogram the keyboard.
  try {
    const { times, period, action } = await scheduler.evaluate();
    note(
      times.polar
        ? `sun: ${times.polar} (${times.source}) -> ${period}`
        : `sun: sunrise=${sun.formatTimeInZone(times.sunrise, configStore.data.timeZone)}` +
            ` sunset=${sun.formatTimeInZone(times.sunset, configStore.data.timeZone)}` +
            ` [${times.source}] -> ${period.toUpperCase()} / ${action.label}`
    );
    scheduler.publish({
      period,
      action: action.action,
      actionLabel: action.label,
      sunrise: times.sunrise ? times.sunrise.toISOString() : null,
      sunset: times.sunset ? times.sunset.toISOString() : null,
      sunSource: times.source,
      polar: times.polar,
    });
    await new Promise((resolve) => setTimeout(resolve, 250)); // let the push land
  } catch (err) {
    problems.push(`scheduler.evaluate failed: ${(err && err.message) || err}`);
  }

  // Confirm the renderer actually rendered rather than merely loading.
  try {
    const probe = await contents.executeJavaScript(`(() => ({
      period: document.getElementById('statusPeriod')?.textContent,
      sunset: document.getElementById('statusSunset')?.textContent,
      hasApi: typeof window.api === 'object',
      sections: document.querySelectorAll('section').length,
      inputs: document.querySelectorAll('input, select').length,
      // A comma-decimal locale renders 41.0082 as "41,0082" in a number
      // input. The HTML spec says .value stays locale independent -- this
      // asserts that, because the same trap was a real bug elsewhere.
      latRaw: document.getElementById('latitude')?.value,
      latParsed: Number(document.getElementById('latitude')?.value),
      locale: navigator.language,
      // The page CSP is img-src 'self'; confirm the About icon survived it
      // rather than trusting that no console error means it loaded.
      aboutIcon: (() => {
        const img = document.querySelector('#about img');
        return img ? img.complete && img.naturalWidth > 0 : null;
      })(),
    }))()`);
    note(`renderer probe: ${JSON.stringify(probe)}`);
    if (!probe.hasApi) problems.push('window.api was not exposed by the preload script');
    if (!probe.sections) problems.push('renderer rendered no sections');
    if (probe.period === 'Starting…') problems.push('renderer never received a status update');
    if (probe.aboutIcon === false) problems.push('the About icon did not load (blocked by the page CSP?)');
    if (!Number.isFinite(probe.latParsed) || Math.abs(probe.latParsed - configStore.data.latitude) > 1e-6) {
      problems.push(
        `latitude does not survive the form round trip under locale ${probe.locale}: ` +
          `raw=${JSON.stringify(probe.latRaw)} parsed=${probe.latParsed} expected=${configStore.data.latitude}`
      );
    }
  } catch (err) {
    problems.push(`renderer probe failed: ${(err && err.message) || err}`);
  }

  // --screenshot=<file> renders the window to a PNG. Handy for documentation
  // and for eyeballing the layout without babysitting a window.
  const screenshotArg = process.argv.find((arg) => arg.startsWith('--screenshot='));
  if (screenshotArg) {
    const target = screenshotArg.slice('--screenshot='.length);
    try {
      window.show();
      // --screenshot-of=<selector> frames a particular section.
      const ofArg = process.argv.find((arg) => arg.startsWith('--screenshot-of='));
      if (ofArg) {
        const selector = ofArg.slice('--screenshot-of='.length);
        await contents.executeJavaScript(
          `document.querySelector(${JSON.stringify(selector)})?.scrollIntoView({block: 'center'})`
        );
      }
      await new Promise((resolve) => setTimeout(resolve, 700));
      const image = await contents.capturePage();
      require('node:fs').writeFileSync(target, image.toPNG());
      note(`screenshot written to ${target}`);
    } catch (err) {
      problems.push(`screenshot failed: ${(err && err.message) || err}`);
    }
  }

  if (problems.length) {
    console.error(`[smoke] FAILED with ${problems.length} problem(s):`);
    for (const problem of problems) console.error(`  - ${problem}`);
  } else {
    console.log('[smoke] OK');
  }

  quitting = true;
  app.exit(problems.length ? 1 : 0);
}

function send(channel, payload) {
  if (settingsWindow && !settingsWindow.isDestroyed()) {
    settingsWindow.webContents.send(channel, payload);
  }
}

// --------------------------------------------------------------------------
// Auto start
// --------------------------------------------------------------------------

function applyAutoStart(enabled, hidden) {
  if (!app.isPackaged) return; // a dev run would register the electron binary
  app.setLoginItemSettings({
    openAtLogin: Boolean(enabled),
    openAsHidden: Boolean(hidden),
    args: hidden ? ['--hidden'] : [],
  });
}

// --------------------------------------------------------------------------
// IPC
// --------------------------------------------------------------------------

const manifest = require('../../package.json');

/** Placeholder repository URLs must not surface as dead links in the UI. */
function publicUrl(value) {
  const url = typeof value === 'string' ? value : value?.url;
  if (typeof url !== 'string' || !/^https?:\/\//.test(url)) return null;
  return url.includes('REPLACE-ME') ? null : url;
}

ipcMain.handle('bootstrap', () => ({
  config: configStore.data,
  status: scheduler.status,
  logs: scheduler.logs,
  packaged: app.isPackaged,
  about: {
    name: manifest.productName || manifest.name,
    description: manifest.description,
    author: manifest.author,
    license: manifest.license,
    repository: publicUrl(manifest.repository),
    issues: publicUrl(manifest.bugs),
  },
  versions: {
    app: app.getVersion(),
    electron: process.versions.electron,
    node: process.versions.node,
    chrome: process.versions.chrome,
  },
  paths: {
    config: configStore.filePath,
    sunCache: scheduler.cachePath,
  },
}));

ipcMain.handle('open-external', async (_event, url) => {
  // Only ever hand http(s) to the OS -- anything else could launch a local
  // handler with attacker-chosen arguments.
  if (typeof url !== 'string' || !/^https:\/\/|^http:\/\//.test(url)) {
    throw new Error('refusing to open a non-http(s) URL');
  }
  await shell.openExternal(url);
});

ipcMain.handle('save-config', (_event, patch) => {
  const previous = configStore.data;
  const config = configStore.save(patch);

  if (config.autoStart !== previous.autoStart || config.startMinimised !== previous.startMinimised) {
    applyAutoStart(config.autoStart, config.startMinimised);
  }

  scheduler.reschedule();
  updateTray(scheduler.status);
  return config;
});

ipcMain.handle('run-now', async () => {
  await scheduler.tick({ force: true });
  return scheduler.status;
});

ipcMain.handle('override', async (_event, kind) => {
  await scheduler.applyManualOverride(kind);
  return scheduler.status;
});

ipcMain.handle('inspect', async () => scheduler.inspect());

ipcMain.handle('preview', async () => {
  const { times, period, action } = await scheduler.evaluate();
  return {
    period,
    action: action.label,
    sunrise: times.sunrise ? times.sunrise.toISOString() : null,
    sunset: times.sunset ? times.sunset.toISOString() : null,
    source: times.source,
    polar: times.polar,
  };
});

ipcMain.handle('locate', async () => lookupLocation({}));

ipcMain.handle('set-enabled', (_event, enabled) => {
  setEnabled(Boolean(enabled));
  return configStore.data;
});

ipcMain.handle('open-path', async (_event, target) => {
  await shell.showItemInFolder(target);
});

ipcMain.handle('quit', () => {
  quitting = true;
  app.quit();
});

ipcMain.handle('hide-window', () => {
  settingsWindow?.hide();
});

process.on('uncaughtException', (err) => {
  reportError(err);
  if (app.isReady()) {
    dialog.showErrorBox('MX Keys Backlight', String((err && err.stack) || err));
  }
});
