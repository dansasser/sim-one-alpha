import { setTimeout as wait } from 'node:timers/promises';

// The Linux listener can be ready before Windows can reach it. Retry the read only.
// A rejected grant or a missing permission is final. Never retry a message here.
export async function prepareChat(gateway, grant, request = fetch) {
  if (!/^http:\/\/127\.0\.0\.1:\d{1,5}$/.test(gateway)) throw Error('Local SIM-ONE address required.');
  for (let attempt = 0; ; attempt++) {
    let response;
    try {
      response = await request(gateway + '/api/shared/sessions', {
        headers: { authorization: 'Bearer ' + grant },
        redirect: 'error',
        signal: AbortSignal.timeout(4000),
      });
    } catch (error) {
      if (attempt >= 16 || error.cause?.code !== 'ECONNREFUSED') throw error;
      await wait(250);
      continue;
    }
    if (!response.ok) throw Error('SIM-ONE did not authorize the desktop (' + response.status + ').');
    const { sessions, permissions } = await response.json();
    if (!sessions?.length || !permissions?.includes('send')) throw Error('This session cannot send messages.');
    return;
  }
}
