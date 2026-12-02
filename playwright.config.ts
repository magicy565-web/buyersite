import { defineConfig } from '@playwright/test';

export default defineConfig({
  testDir: './tests/browser',
  reporter: 'list',
  use: {
    baseURL: 'http://127.0.0.1:4321',
    trace: 'retain-on-failure',
    launchOptions: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH
      ? { executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH }
      : {},
  },
  projects: [1440, 1024, 768, 390, 360].map((width) => ({
    name: String(width),
    use: {
      browserName: 'chromium' as const,
      viewport: { width, height: width <= 390 ? 844 : 1000 },
      isMobile: width <= 390,
      hasTouch: width <= 390,
    },
  })),
  webServer: {
    command: 'pnpm preview --host 127.0.0.1 --port 4321 --ignore-lock',
    url: 'http://127.0.0.1:4321',
    reuseExistingServer: false,
  },
});
