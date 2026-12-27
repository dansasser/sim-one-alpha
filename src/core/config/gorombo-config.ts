import { existsSync, readFileSync } from 'node:fs';
import { dirname, isAbsolute, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  createGoromboRuntimePaths,
  findSourceProjectRoot,
  resolveGoromboRuntimeRoot,
} from '../../core/config/runtime-root.js';

export const goromboRuntimeConfigFilename = 'gorombo.config.json';
export const goromboRuntimeConfigPath = createGoromboRuntimePaths(
  resolveGoromboRuntimeRoot(),
).config;
const sourceProjectRoot = findSourceProjectRoot(import.meta.url);
export const goromboSourceConfigPath = sourceProjectRoot
  ? resolve(sourceProjectRoot, 'src/core/config/gorombo.config.json')
  : '';

export interface GoromboConfig {
  version: 1;
  agent?: {
    name?: string;
  };
  models: GoromboModelConfig;
  storage?: GoromboStorageConfig;
  orchestrator?: Record<string, unknown>;
  workers?: Record<string, unknown>;
  rag?: Record<string, unknown>;
  memory?: Record<string, unknown>;
  protocols?: Record<string, unknown>;
  schedules?: Record<string, unknown>;
  gateway?: GatewayConfig;
  observability?: Record<string, unknown>;
  capabilities?: GoromboCapabilityConfig[];
}

export interface GoromboModelConfig {
  // A fresh public installation awaits an explicit owner selection.
  primary: string | null;
  backup?: string;
}

export interface GoromboStorageConfig {
  flueV2DatabasePath?: string;
  flueDatabasePath?: string;
  sessionDatabasePath?: string;
  vectorStorePath?: string;
}

export interface GatewayConfig {
  mode?: 'dev' | 'terminal' | 'service';
  port?: number;
}

export interface GoromboCapabilityConfig {
  id: string;
  kind: 'skill' | 'tool' | 'worker' | 'mcp';
  name: string;
  description: string;
  source: 'github' | 'local' | 'npm' | 'builtin';
  sourceRef: string;
  version?: string | null;
  enabled?: boolean;
  config?: Record<string, unknown>;
}

export interface LoadGoromboConfigOptions {
  config?: GoromboConfig;
}

export function loadGoromboConfig(options: LoadGoromboConfigOptions = {}): GoromboConfig {
  if (options.config) {
    return validateGoromboConfig(options.config, 'inline config');
  }

  const configPath = resolveRuntimeConfigPath();

  if (!configPath) {
    throw new Error(
      `GOROMBO runtime config file not found. Checked: ${runtimeConfigCandidates().join(', ')}`,
    );
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(configPath, 'utf8')) as unknown;
  } catch (error) {
    throw new Error(`Failed to read GOROMBO runtime config at ${configPath}: ${errorMessage(error)}`);
  }

  return validateGoromboConfig(parsed, configPath);
}

export function validateGoromboConfig(value: unknown, source = 'GOROMBO config'): GoromboConfig {
  if (!isRecord(value)) {
    throw new Error(`${source} must be a JSON object.`);
  }

  if (value.version !== 1) {
    throw new Error(`${source} must declare "version": 1.`);
  }

  if (!isRecord(value.models)) {
    throw new Error(`${source} must define a models object.`);
  }

  const primary = value.models.primary === null ? null : readString(value.models.primary);
  if (primary === undefined) {
    throw new Error(`${source} must define models.primary as a model card key.`);
  }

  const backup = readString(value.models.backup);
  if ('backup' in value.models && (!backup || primary === null)) {
    throw new Error(`${source} requires a selected models.primary and a valid card key for models.backup.`);
  }
  const storage = validateStorageConfig(value.storage, source);
  const capabilities = validateCapabilitiesConfig(value.capabilities, source);
  const gateway = validateGatewayConfig(value.gateway, source);

  return {
    ...value,
    version: 1,
    models: {
      primary,
      ...(backup ? { backup } : {}),
    },
    ...(storage ? { storage } : {}),
    ...(capabilities ? { capabilities } : {}),
    ...(gateway ? { gateway } : {}),
  } as GoromboConfig;
}

const VALID_CAPABILITY_KINDS = new Set(['skill', 'tool', 'worker', 'mcp']);
const VALID_CAPABILITY_SOURCES = new Set(['github', 'local', 'npm', 'builtin']);

function validateCapabilitiesConfig(
  value: unknown,
  source: string,
): GoromboCapabilityConfig[] | undefined {
  if (value === undefined) {
    return undefined;
  }

  if (!Array.isArray(value)) {
    throw new Error(`${source} capabilities must be an array when provided.`);
  }

  const result: GoromboCapabilityConfig[] = [];
  for (let i = 0; i < value.length; i++) {
    const entry = value[i];
    if (!isRecord(entry)) {
      throw new Error(`${source} capabilities[${i}] must be a JSON object.`);
    }

    const id = readString(entry.id);
    if (!id) {
      throw new Error(`${source} capabilities[${i}].id must be a non-empty string.`);
    }

    const kind = readString(entry.kind);
    if (!kind || !VALID_CAPABILITY_KINDS.has(kind)) {
      throw new Error(
        `${source} capabilities[${i}].kind must be one of: ${[...VALID_CAPABILITY_KINDS].join(', ')}`,
      );
    }

    const name = readString(entry.name);
    if (!name) {
      throw new Error(`${source} capabilities[${i}].name must be a non-empty string.`);
    }

    const description = readString(entry.description);
    if (!description) {
      throw new Error(`${source} capabilities[${i}].description must be a non-empty string.`);
    }

    const capabilitySource = readString(entry.source);
    if (!capabilitySource || !VALID_CAPABILITY_SOURCES.has(capabilitySource)) {
      throw new Error(
        `${source} capabilities[${i}].source must be one of: ${[...VALID_CAPABILITY_SOURCES].join(', ')}`,
      );
    }

    const sourceRef = readString(entry.sourceRef);
    if (!sourceRef) {
      throw new Error(`${source} capabilities[${i}].sourceRef must be a non-empty string.`);
    }

    const version = entry.version === undefined || entry.version === null
      ? null
      : readString(entry.version);

    const enabled =
      entry.enabled === undefined ? undefined : Boolean(entry.enabled);

    const config =
      entry.config === undefined ? {} : (isRecord(entry.config) ? entry.config : {});

    result.push({
      id,
      kind: kind as GoromboCapabilityConfig['kind'],
      name,
      description,
      source: capabilitySource as GoromboCapabilityConfig['source'],
      sourceRef,
      ...(version !== null ? { version } : {}),
      ...(enabled !== undefined ? { enabled } : {}),
      config,
    });
  }

  return result;
}

function validateStorageConfig(value: unknown, source: string): GoromboStorageConfig | undefined {
  if (value === undefined) {
    return undefined;
  }

  if (!isRecord(value)) {
    throw new Error(`${source} storage must be a JSON object when provided.`);
  }

  const flueV2DatabasePath = readOptionalStoragePath(value, 'flueV2DatabasePath', source);
  const flueDatabasePath = readOptionalStoragePath(value, 'flueDatabasePath', source);
  const sessionDatabasePath = readOptionalStoragePath(value, 'sessionDatabasePath', source);
  const vectorStorePath = readOptionalStoragePath(value, 'vectorStorePath', source);

  return {
    ...(flueV2DatabasePath ? { flueV2DatabasePath } : {}),
    ...(flueDatabasePath ? { flueDatabasePath } : {}),
    ...(sessionDatabasePath ? { sessionDatabasePath } : {}),
    ...(vectorStorePath ? { vectorStorePath } : {}),
  };
}

const VALID_GATEWAY_MODES = new Set(['dev', 'terminal', 'service']);

function validateGatewayConfig(value: unknown, source: string): GatewayConfig | undefined {
  if (value === undefined) {
    return undefined;
  }

  if (!isRecord(value)) {
    throw new Error(`${source} gateway must be a JSON object when provided.`);
  }

  const result: GatewayConfig = {};

  if ('mode' in value) {
    const mode = readString(value.mode);
    if (!mode || !VALID_GATEWAY_MODES.has(mode)) {
      throw new Error(`${source} gateway.mode must be one of: ${[...VALID_GATEWAY_MODES].join(', ')}.`);
    }
    result.mode = mode as GatewayConfig['mode'];
  }

  if ('port' in value) {
    const port = value.port;
    if (typeof port !== 'number' || !Number.isInteger(port) || port < 1 || port > 65535) {
      throw new Error(`${source} gateway.port must be an integer between 1 and 65535.`);
    }
    result.port = port;
  }

  return result;
}

function readOptionalStoragePath(
  storage: Record<string, unknown>,
  field: keyof GoromboStorageConfig,
  source: string,
): string | undefined {
  if (!(field in storage)) {
    return undefined;
  }

  const value = readString(storage[field]);
  if (!value) {
    throw new Error(`${source} validateStorageConfig storage.${field} must be a non-empty string when provided.`);
  }

  return value;
}

function readString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined;
}

function resolveRuntimeConfigPath(): string | undefined {
  return runtimeConfigCandidates().find((candidate) => existsSync(candidate));
}

function runtimeConfigCandidates(): string[] {
  const modulePath = fileURLToPath(import.meta.url);
  const moduleDirectory = dirname(modulePath);
  const runtimeRoot = dirname(goromboRuntimeConfigPath);
  if (isWithin(runtimeRoot, modulePath)) {
    return [goromboRuntimeConfigPath];
  }

  return [
    goromboRuntimeConfigPath,
    ...(sourceProjectRoot ? [goromboSourceConfigPath] : []),
    resolve(moduleDirectory, goromboRuntimeConfigFilename),
  ].filter((candidate, index, candidates) => candidate && candidates.indexOf(candidate) === index);
}

function isWithin(rootPath: string, candidatePath: string): boolean {
  const relativePath = relative(resolve(rootPath), resolve(candidatePath));
  return (
    relativePath === '' ||
    (!relativePath.startsWith('..') && !isAbsolute(relativePath))
  );
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
