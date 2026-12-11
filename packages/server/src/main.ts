import { buildApp } from './app.js';
import { config } from './config.js';
import { seedIfEmpty } from './seed.js';

const { app, ctx } = await buildApp();
await seedIfEmpty(ctx, config.samplesDir, app.log);
await app.listen({ port: config.port, host: config.host });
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
