import { cloudflare } from '@cloudflare/vite-plugin';
import { defineConfig } from 'vite';

export default defineConfig(({ mode }) => ({
  plugins:
    mode === 'test'
      ? []
      : [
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
