// @ts-check
import { defineConfig, fontProviders } from 'astro/config';
import tailwindcss from '@tailwindcss/vite';
import mdx from '@astrojs/mdx';
import sitemap from '@astrojs/sitemap';
import icon from 'astro-icon';
import react from '@astrojs/react';

export default defineConfig({
  site: process.env.SITE_URL ?? 'https://buyersite.dev',
  integrations: [mdx(), react(), sitemap(), icon()],
  fonts: [
    { provider: fontProviders.fontsource(), name: 'DM Sans', cssVariable: '--font-heading', weights: [400, 500, 600, 700], styles: ['normal'], subsets: ['latin'], fallbacks: ['Arial', 'sans-serif'] },
    { provider: fontProviders.fontsource(), name: 'DM Serif Display', cssVariable: '--font-body', weights: [400], styles: ['normal', 'italic'], subsets: ['latin'], fallbacks: ['Georgia', 'serif'] }
  ],
  vite: {
    server: { allowedHosts: ['terminal.local'] },
    plugins: [tailwindcss()],
    build: { cssTarget: ['chrome123', 'edge123', 'firefox120', 'safari17.5'] }
  },
  server: { host: '0.0.0.0' }
});
