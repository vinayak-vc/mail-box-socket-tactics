import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import fs from 'node:fs';
import path from 'node:path';

/**
 * The broker moves off busy ports and writes the ports it really got to <home>/data/runtime.json
 * (src/config/Ports.js). The dev server proxies to that port: runtime file (its process must be alive),
 * then MAILBOX_HTTP_PORT, then the default 8766.
 */
function brokerHttpPort(): number {
  const home = process.env.MAILSOCKET_HOME && process.env.MAILSOCKET_HOME.trim()
    ? path.resolve(process.env.MAILSOCKET_HOME.trim())
    : path.resolve(__dirname, '..');
  try {
    const rt = JSON.parse(fs.readFileSync(path.join(home, 'data', 'runtime.json'), 'utf8'));
    process.kill(rt.pid, 0); // throws when the broker process is gone (stale file)
    if (Number.isInteger(rt.httpPort) && rt.httpPort > 0 && rt.httpPort < 65536) return rt.httpPort;
  } catch { /* no live broker file: fall through */ }
  const env = parseInt(process.env.MAILBOX_HTTP_PORT || '', 10);
  return Number.isInteger(env) && env > 0 && env < 65536 ? env : 8766;
}

const httpPort = brokerHttpPort();
const target = `http://127.0.0.1:${httpPort}`;

export default defineConfig({
  plugins: [react()],
  define: { __MST_DEV_HTTP_PORT__: JSON.stringify(httpPort) },
  server: {
    port: 5173,
    proxy: {
      '/api': { target, changeOrigin: true },
      '/health': { target, changeOrigin: true },
      '/status': { target, changeOrigin: true }
    }
  }
});
