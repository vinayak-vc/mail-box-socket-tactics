#!/usr/bin/env node
/**
 * artifact-info.js (BT-25) - after a build: lists the installers in dist-app/, checks each belongs to the version
 * in package.json (the version is read from package.json ONLY, never parsed from a file name), and writes
 * dist-app/build-info.json with size + SHA-256 per file for the release tool (BT-29).
 *   node scripts/artifact-info.js [--expect-tag v1.2.3]
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const root = path.resolve(__dirname, '..');
const outDir = path.join(root, 'dist-app');
const version = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8')).version;
const i = process.argv.indexOf('--expect-tag');
if (!/^\d+(\.\d+){1,3}$/.test(version)) { console.error(`package.json version '${version}' is not dotted-numeric`); process.exit(1); }
if (i >= 0 && process.argv[i + 1] !== `v${version}`) {
  console.error(`tag ${process.argv[i + 1]} does not match package.json version ${version}`); process.exit(1);
}
const files = fs.existsSync(outDir) ? fs.readdirSync(outDir).filter(f => /\.(exe|dmg|AppImage)$/i.test(f)) : [];
if (files.length === 0) { console.error('no installers in dist-app/'); process.exit(1); }
const info = { version, builtUtc: new Date().toISOString(), files: [] };
for (const f of files) {
  if (!f.includes(version)) { console.error(`${f} does not carry version ${version}`); process.exit(1); }
  const buf = fs.readFileSync(path.join(outDir, f));
  const platform = /\.exe$/i.test(f) ? 'windows' : /\.AppImage$/i.test(f) ? 'linux-x64' : (/arm64/.test(f) ? 'macos-arm64' : 'macos-x64');
  info.files.push({ file: f, platform, sizeBytes: buf.length, sha256: crypto.createHash('sha256').update(buf).digest('hex') });
}
fs.writeFileSync(path.join(outDir, 'build-info.json'), JSON.stringify(info, null, 2));
for (const f of info.files) console.log(`${f.platform.padEnd(12)} ${f.file} ${f.sizeBytes} bytes sha256 ${f.sha256}`);
