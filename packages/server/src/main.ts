import { buildApp } from './app.js';
import { config } from './config.js';
import { seedIfEmpty } from './seed.js';

const { app, ctx } = await buildApp();
await seedIfEmpty(ctx, config.samplesDir, app.log);
try {
  await app.listen({ port: config.port, host: config.host });
} catch (err) {
  if ((err as NodeJS.ErrnoException).code === 'EADDRINUSE') {
    console.error(
      `\nPort ${config.port} is already in use. Markdown Studio (or another app) is probably already running.\n` +
        `  • Open http://localhost:${config.port} if it's Markdown Studio, or stop it (Ctrl+C in its terminal)\n` +
        `  • Or start on another port:  PORT=${config.port + 1} npm start\n`,
    );
    await app.close();
    process.exit(1);
  }
  throw err;
}
ctx.exports.recover();
app.log.info(`Markdown Studio ready → http://localhost:${config.port}`);

let closing = false;
for (const sig of ['SIGINT', 'SIGTERM'] as const) {
  process.on(sig, async () => {
    if (closing) process.exit(1);
    closing = true;
    app.log.info('shutting down…');
    await app.close();
    process.exit(0);
  });
}
