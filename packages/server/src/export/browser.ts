import { type Browser, chromium } from 'playwright';
import { config } from '../config.js';

/**
 * One shared Chromium for all exports.
 *
 * Launching a browser per export costs ~300–800 ms and ~150 MB; ten simultaneous
 * exports would mean ten browsers. Instead each job gets an isolated, cheap
 * BrowserContext in this one process, and concurrency is bounded by the queue.
 * If Chromium crashes, the next job transparently relaunches it.
 */
export class BrowserManager {
  private browser: Promise<Browser> | null = null;

  async get(): Promise<Browser> {
    if (!this.browser) {
      const launching = chromium
        .launch({
          executablePath: config.chromiumPath,
          args: [
            '--font-render-hinting=none', // identical glyph metrics run to run
            '--disable-gpu',
            '--disable-dev-shm-usage', // containers have a tiny /dev/shm
            '--disable-extensions',
            ...(process.env.CHROMIUM_NO_SANDBOX ? ['--no-sandbox'] : []),
          ],
        })
        .then((b) => {
          b.on('disconnected', () => {
            if (this.browser === launching) this.browser = null;
          });
          return b;
        });
      this.browser = launching;
      launching.catch(() => {
        if (this.browser === launching) this.browser = null;
      });
    }
    return this.browser;
  }

  async close(): Promise<void> {
    const b = this.browser;
    this.browser = null;
    if (b) await (await b.catch(() => null))?.close().catch(() => {});
  }
}
