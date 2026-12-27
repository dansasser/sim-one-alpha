import './core/config/runtime-environment-bootstrap.js';
import { createAgentRouter } from '@flue/runtime/routing';
import { Hono } from 'hono';
import { Orchestrator } from './agents/orchestrator.js';
import './core/models/runtime.js';
import './engine/schedules/boot.js';
import { isLoopbackRequest, requireApiSecret } from './api/middleware/api-secret.js';
import { gatewayProbe, gatewayProtocol, publishGatewayInstance } from './core/config/gateway-instance.js';
import { resolveGoromboRuntimeRoot } from './core/config/runtime-root.js';
import { registerChatEventRoutes } from './api/routes/chat-events.js';
import { registerChatSessionRoutes } from './api/routes/chat-sessions.js';
import { registerApprovalRoutes } from './api/routes/approval-routes.js';
import { registerKnowledgeRoutes } from './api/routes/knowledge.js';
import { registerSchedulesRoutes } from './api/routes/schedules.js';
import { registerTelemetryRoutes } from './api/routes/telemetry.js';
import { registerTelegramAdminRoutes } from './api/routes/telegram-admin.js';
import { registerFlueTelemetryObserver } from './core/telemetry/flue-telemetry.js';
import { channel as telegramChannel } from './channels/telegram.js';

registerFlueTelemetryObserver();

const app = new Hono();

app.get('/health', (c) => {
  if (c.req.header(gatewayProbe) === gatewayProtocol && isLoopbackRequest(c) &&
      !c.req.header('origin') && !c.req.header('sec-fetch-site')) {
    const env = c.env as { incoming?: { socket?: { localPort?: number } } };
    const port = env?.incoming?.socket?.localPort;
    if (port) {
      c.header('cache-control', 'no-store');
      c.header(gatewayProbe, publishGatewayInstance(resolveGoromboRuntimeRoot(), port));
    }
  }
  return c.json({ ok: true });
});

app.use('/agents/*', requireApiSecret);
app.use('/api/schedules/*', requireApiSecret);
registerChatEventRoutes(app);
registerChatSessionRoutes(app);
registerKnowledgeRoutes(app);
registerSchedulesRoutes(app);
registerTelemetryRoutes(app);
registerApprovalRoutes(app);
registerTelegramAdminRoutes(app);
app.route('/agents/orchestrator', createAgentRouter(Orchestrator));
app.route('/channels/telegram', telegramChannel.route());

export default app;
