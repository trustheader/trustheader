import { cloudflare } from '@cloudflare/vite-plugin';
import react from '@vitejs/plugin-react';
import { defineConfig } from 'vite';

export default defineConfig(({ mode }) => ({
  build: {
    rolldownOptions: {
      output: {
        codeSplitting: {
          groups: [
            {
              name: 'echarts',
              test: /node_modules[\\/]echarts[\\/]/,
              maxSize: 250 * 1024,
            },
          ],
        },
      },
    },
  },
  plugins:
    mode === 'test'
      ? []
      : [
          react(),
          cloudflare({
            configPath: 'scripts/dev/config/app.jsonc',
            remoteBindings: false,
            persistState: { path: '.wrangler/dx-state' },
            auxiliaryWorkers: [
              { configPath: 'scripts/dev/config/ingest.jsonc', devOnly: true },
              {
                configPath: 'scripts/dev/config/processor.jsonc',
                devOnly: true,
              },
              { configPath: 'scripts/dev/config/public.jsonc', devOnly: true },
            ],
          }),
        ],
}));
