/**
 * settings.js (BT-24) - tiny app settings file in the home folder: <home>/config/app-settings.json
 */
const fs = require('fs');
const path = require('path');

const DEFAULTS = Object.freeze({ openIn: 'window', startOnLogin: false });
const OPEN_IN = ['window', 'browser'];

function settingsPath(home) { return path.join(home, 'config', 'app-settings.json'); }

function load(home) {
  try {
    const raw = JSON.parse(fs.readFileSync(settingsPath(home), 'utf8'));
    return {
      openIn: OPEN_IN.includes(raw.openIn) ? raw.openIn : DEFAULTS.openIn,
      startOnLogin: raw.startOnLogin === true
    };
  } catch (_) { return { ...DEFAULTS }; }
}

function save(home, settings) {
  const p = settingsPath(home);
  fs.mkdirSync(path.dirname(p), { recursive: true });
  const clean = {
    openIn: OPEN_IN.includes(settings.openIn) ? settings.openIn : DEFAULTS.openIn,
    startOnLogin: settings.startOnLogin === true
  };
  const tmp = `${p}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(clean, null, 2));
  fs.renameSync(tmp, p);
  return clean;
}

module.exports = { load, save, DEFAULTS, settingsPath };
