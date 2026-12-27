// Flue can evaluate a scanned agent before app.ts. Register providers only
// after the canonical owner file has replaced inherited provider settings.
import '../config/runtime-environment-bootstrap.js';
import { configureModelProviders } from '../../core/models/providers/index.js';

export function configureModelRuntime(): void {
  configureModelProviders();
}

configureModelRuntime();
