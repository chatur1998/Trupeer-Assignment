// Installs Playwright's Chromium (used for PDF export) unless a system browser is configured.
import { spawnSync } from 'node:child_process';

if (process.env.CHROMIUM_PATH) {
  console.log(`[browsers] Using system Chromium at ${process.env.CHROMIUM_PATH}`);
  process.exit(0);
}
console.log('[browsers] Ensuring Playwright Chromium is installed (one-time, ~150 MB)…');
const r = spawnSync('npx', ['playwright', 'install', 'chromium'], { stdio: 'inherit', shell: process.platform === 'win32' });
process.exit(r.status ?? 1);
