/// <reference types="vite/client" />

/** Broker HTTP port for the Vite dev server, injected by vite.config.ts (never used in the built dashboard). */
declare const __MST_DEV_HTTP_PORT__: number;

interface Window {
  mailSocket?: { selectProjectFolder?: () => Promise<string | null> };
}
