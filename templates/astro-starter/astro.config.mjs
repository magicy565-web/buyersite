import { defineConfig } from 'astro/config';
import { fileURLToPath } from 'node:url';

export default defineConfig({
  site: process.env.SITE_URL ?? 'https://example.com',
  output: 'static',
  vite: { cacheDir: fileURLToPath(new URL('./.astro/vite/', import.meta.url)) },
  build: { format: 'directory' }
});
