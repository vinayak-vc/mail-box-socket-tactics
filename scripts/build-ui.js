#!/usr/bin/env node
/**
 * build-ui.js  (npm run build:ui)
 * Builds the dashboard now (installing its dependencies first when needed), even if it looks current.
 * The broker does the same by itself at start-up when the build is missing or outdated.
 */
const { ensureClientBuild } = require('../src/service/ClientBuilder');

ensureClientBuild({ force: true, log: console }).then((r) => {
  if (r.status === 'built') console.log('Dashboard built.');
  else console.error(`Dashboard build ${r.status}${r.reason ? `: ${r.reason}` : ''}`);
  process.exit(r.status === 'built' ? 0 : 1);
});
