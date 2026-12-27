import { setTimeout as wait } from 'node:timers/promises';

// Retry just one interrupted read, including a reset while consuming its body.
export async function readOnceAfterReset(read, signal) {
  try {
    return await read();
  } catch (error) {
    if (signal.aborted || !(error instanceof TypeError)) throw error;
    if (!['ECONNRESET', 'UND_ERR_SOCKET'].includes(error.cause?.code)) throw error;
    await wait(100, undefined, { signal });
    return read();
  }
}

// The Linux listener can be ready before Windows can reach it. Retry the read only.
// A rejected grant or a missing permission is final. Never retry a message here.
export async function prepareChat(gateway, grant, request = fetch) {
  if (!/^http:\/\/127\.0\.0\.1:\d{1,5}$/.test(gateway)) throw Error('Local SIM-ONE address required.');
  for (let attempt = 0; ; attempt++) {
    const signal = AbortSignal.timeout(4000);
    let inventory;
    try {
      inventory = await readOnceAfterReset(async () => {
        const response = await request(gateway + '/api/shared/sessions', {
          headers: { authorization: 'Bearer ' + grant },
          redirect: 'error',
          signal,
        });
        if (!response.ok) throw Error('SIM-ONE did not authorize the desktop (' + response.status + ').');
        return response.json();
      }, signal);
    } catch (error) {
      if (attempt >= 16 || error.cause?.code !== 'ECONNREFUSED') throw error;
      await wait(250);
      continue;
    }
    const { sessions, permissions } = inventory;
    if (!sessions?.length || !permissions?.includes('send')) throw Error('This session cannot send messages.');
    return;
  }
}
