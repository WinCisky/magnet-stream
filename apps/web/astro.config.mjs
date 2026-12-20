// @ts-check
import { defineConfig } from 'astro/config';

import svelte from '@astrojs/svelte';
import tailwindcss from '@tailwindcss/vite';
import { libmediaChunks } from './scripts/vite-libmedia.mjs';
import { streamWorker } from './scripts/stream-sw.mjs';
import { resolveEscalation } from './src/lib/magnet/gateway-config.ts';
import { resolveIceServers } from './src/lib/torrent/webrtc-config.ts';

/** @returns {import('vite').Plugin} */
function defaultGateway() {
  return {
    name: 'magnet-stream:default-gateway',
    configResolved(config) {
      try {
        resolveEscalation(config.env);
        resolveIceServers(config.env.PUBLIC_WEBRTC_ICE_SERVERS);
      } catch (e) {
        throw new Error(`invalid gateway configuration: ${e instanceof Error ? e.message : String(e)}`, { cause: e });
      }
    },
  };
}

export default defineConfig({
  site: process.env.SITE_URL || undefined,
  base: '/',
  integrations: [svelte(), streamWorker()],

  vite: {
    server: {
      headers: {
        "Cross-Origin-Opener-Policy": "same-origin",
        "Cross-Origin-Embedder-Policy": "require-corp",
        "Cross-Origin-Resource-Policy": "cross-origin",
      },
    },
    plugins: [tailwindcss(), libmediaChunks(), defaultGateway()],
    define: {
      __MW_BUILD__: JSON.stringify(new Date().toISOString().slice(0, 16) + 'Z'),
    },
    resolve: {
      alias: {
        $lib: new URL('./src/lib', import.meta.url).pathname
      }
    }
  }
});