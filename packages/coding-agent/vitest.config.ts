import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    globals: true,
    environment: 'node',
    testTimeout: 30000, // 30 seconds for API calls
    server: {
      deps: {
        // Native/wasm deps that Vite shouldn't try to bundle/optimize
        external: [/@silvia-odwyer\/photon-node/, 'better-sqlite3'],
      },
    },
  },
});
