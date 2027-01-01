// Development only. Start the same compiled Flue app with an explicit loopback address.
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
const { startFlueNodeServer } = await import(pathToFileURL(resolve('sim-one-alpha/app.mjs')).href);

const server = await startFlueNodeServer({
  port: Number(process.env.PORT),
  hostname: '127.0.0.1',
  quiet: true,
});
let stopping = false;
async function stop() {
  if (stopping) return;
  stopping = true;
  const deadline = setTimeout(() => process.exit(1), 15000);
  deadline.unref();
  try {
    await server.stop();
    process.exit(0);
  } catch {
    process.exit(1);
  }
}
process.on('SIGTERM', stop);
process.on('SIGINT', stop);
process.on('disconnect', stop);
if (process.connected) process.send({ ready: true });
else await stop();
