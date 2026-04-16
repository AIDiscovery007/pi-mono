import { resolve } from 'node:path';
import { defineConfig } from 'vitest/config';

export default defineConfig({
	resolve: {
		alias: [
			{ find: '@mariozechner/pi-ai/oauth', replacement: resolve(__dirname, '../ai/src/oauth.ts') },
			{ find: '@mariozechner/pi-ai/bedrock-provider', replacement: resolve(__dirname, '../ai/src/bedrock-provider.ts') },
			{ find: '@mariozechner/pi-ai', replacement: resolve(__dirname, '../ai/src/index.ts') },
			{ find: '@mariozechner/pi-agent-core', replacement: resolve(__dirname, '../agent/src/index.ts') },
			{ find: '@mariozechner/pi-tui', replacement: resolve(__dirname, '../tui/src/index.ts') },
		],
	},
  test: {
    globals: true,
    environment: 'node',
    testTimeout: 30000, // 30 seconds for API calls
    server: {
      deps: {
        external: [/@silvia-odwyer\/photon-node/],
      },
    },
  },
});
