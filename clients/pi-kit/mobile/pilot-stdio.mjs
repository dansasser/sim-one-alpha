// Windows invokes this helper in WSL. Only the synthetic owner secret travels over stdin.
import { once } from 'node:events';
import { createInterface } from 'node:readline';
import { startGateway } from './pilot-gateway.mjs';

process.umask(0o077);
const input = createInterface({ input: process.stdin });
const closed = once(input, 'close');
const [secret] = await once(input, 'line');
const gateway = await startGateway(process.argv[2], secret);
try {
  process.stdout.write(JSON.stringify({ port: gateway.port }) + '\n');
  await closed;
} finally {
  await gateway.close();
}
