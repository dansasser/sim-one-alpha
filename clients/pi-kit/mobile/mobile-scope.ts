// Installed only in the disposable Android pilot's Pi Kit backend.
import { AsyncLocalStorage } from 'node:async_hooks';
import { timingSafeEqual } from 'node:crypto';
import { ForbiddenException } from '@nestjs/common';
import type { Request, Response, NextFunction } from 'express';
import type { Workspace } from '@pi-kit/protocol';
import type { BackendConfig } from '../../app/config';
import { RunPolicyScope } from '../../pi/run-policy';
import { simOne, type SimOneEngine } from './sim-one-engine';

const context = new AsyncLocalStorage<SimOneEngine>();
const workspace = '/SIM-ONE';
const header = 'x-pi-peer-simone';

export function requestEngine() {
  if (!simOne || !RunPolicyScope.relayed.getStore()) return simOne;
  const mobile = context.getStore();
  if (!mobile) throw new ForbiddenException('No mobile session.');
  return mobile;
}

export function mobileWorkspace(): Workspace | undefined {
  if (!context.getStore()) return;
  return {
    cwd: workspace, name: 'SIM-ONE Alpha', lastOpenedAt: 0, threadCount: 1, collapsed: false,
    hidden: false, attendant: false, agents: false, branch: null,
  };
}

function matches(value: string | undefined, expected: string | undefined) {
  if (!value || !expected) return false;
  const a = Buffer.from(value);
  const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}

// Defense in depth. Only these operations may reach the shared gateway, even on a future UI change.
export function permits(id: string, path: string, body?: unknown) {
  if (!body && path === '') return true;
  const [base] = path.split('?');
  if (!base.startsWith('/' + id + '/')) return false;
  const operation = base.slice(id.length + 2);
  if (body) return operation === 'turns';
  return ['status', 'observe', 'transcript'].includes(operation) || /^turns\/[a-f0-9-]{36}$/.test(operation);
}

function routes(req: Request, id: string): boolean {
  const path = req.originalUrl.split('?')[0];
  if (req.method === 'GET') {
    return ['/api/health', '/api/instance', '/api/setup', '/api/settings', '/api/workspaces',
      '/api/threads', '/api/threads/' + id, '/api/copilotkit/info'].includes(path);
  }
  if (req.method === 'PUT') {
    return (path === '/api/settings/thread' && req.body?.value === id) ||
      (path === '/api/settings/workspace' && req.body?.value === workspace);
  }
  if (req.method !== 'POST') return false;
  if (path === '/api/threads/' + id + '/seen') return true;
  if (!['/api/copilotkit/agent/pi/connect', '/api/copilotkit/agent/pi/run'].includes(path)) return false;
  return req.body?.threadId === id && !req.body?.resume?.length && !req.body?.piKitRemoteTeamPolicy;
}

export function mobileRequest(config: BackendConfig) {
  const proof = process.env['SIM_ONE_MOBILE_PROOF'];
  return async (req: Request, res: Response, next: NextFunction) => {
    const relayed = RunPolicyScope.relayed.getStore();
    const stamp = req.get(header);
    delete req.headers[header];
    const device = req.get('x-pi-device-id');
    if (!relayed && !stamp && !device) return next();
    const deny = () => res.status(403).json({ error: 'Mobile access unavailable.' });
    const [secret, bound, id, until, token, extra] = (stamp ?? '').split('.');
    const expires = Number(until);
    if (!simOne || !relayed || req.get('x-pi-kit-relayed') !== '1' ||
        !matches(req.get('authorization'), 'Bearer ' + config.token) || !matches(secret, proof) ||
        extra !== undefined || !device || bound !== device || !/^[\w-]{43}$/.test(device) ||
        !/^[\w-]{1,128}$/.test(id) || !Number.isSafeInteger(expires) || expires <= Date.now() ||
        !routes(req, id)) return deny();
    try {
      const mobile = simOne.forPhone(token, workspace, (path, body) => {
        RunPolicyScope.assertExternalAgentHost(config);
        if (context.getStore() !== mobile || !RunPolicyScope.relayed.getStore() || RunPolicyScope.current() ||
            res.destroyed || Date.now() >= expires || !permits(id, path, body))
          throw new ForbiddenException('Mobile access ended.');
      });
      await context.run(mobile, async () => {
        // Check the actual grant for every request, including bootstrap and reconnect.
        const rows = await mobile.rows();
        if (rows.length !== 1 || rows[0].id !== id || mobile.state(id).historyOnly) return deny();
        res.set('Cache-Control', 'no-store');
        const path = req.originalUrl.split('?')[0];
        // No local settings, provider credentials, native activity streams or filesystem paths.
        if (path === '/api/settings') return res.json({ workspace, thread: id });
        if (path === '/api/setup') return res.json({
          os: { platform: '', arch: '', release: '' }, pi: { version: '', source: 'bundled' },
          pathPi: { found: false }, agentDir: { path: '', exists: false, auth: [], hasModelsJson: false,
            hasSettings: false, sessionCount: 0 }, providers: [], localServers: [],
          needsSetup: false, existingSetupWorks: false, autoOpenOff: true,
        });
        if (req.method === 'PUT' || path.endsWith('/seen')) return res.status(204).end();
        return next();
      });
    } catch {
      if (!res.headersSent) deny();
      else res.destroy();
    }
  };
}
