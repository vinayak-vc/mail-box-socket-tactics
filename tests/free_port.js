/**
 * free_port.js
 * Hands out TCP ports for the test suites so two test runs at the same time (two agents, two
 * terminals) never get the same port.
 *
 * Asking the OS for port 0 and closing the socket is not enough on its own: the OS hands the
 * same number to the next caller, and the suites bind a while later. So every port is also
 * reserved with a small lock file in the system temp folder (created with the exclusive "wx" flag,
 * holding the owner's pid). A port reserved by another live process is skipped; a lock left by a
 * process that is gone is taken over. Locks are removed when this process exits.
 */
const fs = require('fs');
const net = require('net');
const os = require('os');
const path = require('path');

const LOCK_DIR = path.join(os.tmpdir(), 'mst-test-ports');
const mine = new Set();
let cleanupRegistered = false;

function pidAlive(pid) {
  try { process.kill(pid, 0); return true; } catch (err) { return err.code === 'EPERM'; }
}

function registerCleanup() {
  if (cleanupRegistered) return;
  cleanupRegistered = true;
  process.on('exit', () => {
    for (const port of mine) {
      try { fs.unlinkSync(path.join(LOCK_DIR, `${port}.lock`)); } catch (_) {}
    }
  });
}

/** Returns true when this process now owns the reservation for `port`. */
function reserve(port) {
  fs.mkdirSync(LOCK_DIR, { recursive: true });
  const lockPath = path.join(LOCK_DIR, `${port}.lock`);
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      fs.writeFileSync(lockPath, String(process.pid), { flag: 'wx' });
      mine.add(port);
      registerCleanup();
      return true;
    } catch (err) {
      if (err.code !== 'EEXIST') throw err;
      let owner = 0;
      try { owner = Number(fs.readFileSync(lockPath, 'utf8')) || 0; } catch (_) { /* vanished: retry */ }
      if (owner && owner !== process.pid && pidAlive(owner)) return false; // another live run holds it
      try { fs.unlinkSync(lockPath); } catch (_) {} // stale lock: remove and retry once
    }
  }
  return false;
}

function osFreePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
  });
}

async function getFreePort() {
  for (let i = 0; i < 200; i++) {
    const port = await osFreePort();
    if (!mine.has(port) && reserve(port)) return port;
  }
  throw new Error('free_port: could not reserve a free port after 200 tries');
}

async function getFreePorts(count) {
  const ports = [];
  for (let i = 0; i < count; i++) {
    ports.push(await getFreePort());
  }
  return ports;
}

module.exports = { getFreePort, getFreePorts };
