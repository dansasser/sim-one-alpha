import { join, resolve } from 'node:path';

// Only the Linux gateway reads these values. Storage, gateway identity and
// the workspace are chosen by the launcher, never copied from the owner.
const gatewayKeys = new Set([
  'OLLAMA_API_KEY', 'OLLAMA_CLOUD_API_KEY', 'OLLAMA_CLOUD_BASE_URL',
  'OLLAMA_LOCAL_API_KEY', 'OLLAMA_LOCAL_BASE_URL',
  'RUNPOD_API_KEY', 'RUNPOD_CHAT_BASE_URL', 'RUNPOD_API_BASE_URL',
  'CODEX_BRAIN_LOCAL_API_KEY', 'CODEX_BRAIN_LOCAL_API_URL',
  'GOROMBO_WEB_SEARCH_PROVIDER', 'GOROMBO_WEB_SEARCH_FALLBACK',
  'GOROMBO_OPENAI_SEARCH_API_KEY', 'GOROMBO_OPENAI_SEARCH_MODEL',
  'OLLAMA_WEB_SEARCH_BASE_URL', 'OLLAMA_WEB_SEARCH_TIMEOUT_MS',
  'GITHUB_PERSONAL_ACCESS_TOKEN',
]);

// Match the gateway config reader without modifying the owner's staged keys.
function normalizedModels(staged) {
  const models = { ...staged };
  for (const role of ['primary', 'backup']) {
    if (typeof models[role] === 'string') models[role] = models[role].trim();
  }
  return models;
}

// The preview replaces HOME with a private session directory. Let an
// explicitly selected local CLI find its own profile without copying it.
export function gatewayCodexHome(models, home, codexHome) {
  const { primary, backup } = normalizedModels(models);
  if (![primary, backup].includes('installed-codex-astra')) return {};
  return { CODEX_HOME: codexHome?.trim() ? resolve(codexHome) : join(home, '.codex') };
}

export function assertGatewaySelection(primary, status) {
  if (typeof primary !== 'string' || !primary.trim() || status.modelKey !== primary.trim()) {
    throw Error('The gateway did not confirm the requested card.');
  }
  if (typeof status.model !== 'string' || !status.model.trim()) {
    throw Error('The gateway did not report a configured model label.');
  }
}

export function desktopSettings(staged, owner, { astra = false, override, astraCheck = false } = {}) {
  const primary = astra ? 'connect-brain-astra' : override?.trim();
  const models = primary ? { primary } : normalizedModels(staged);
  if (typeof models.primary !== 'string' || !models.primary) {
    throw Error('Choose a model with sim-one models list and sim-one models select KEY, or set SIM_ONE_DESKTOP_MODEL.');
  }
  const selected = new Set([models.primary, models.backup]);
  const allowed = astraCheck ? new Set() : new Set(gatewayKeys);
  if (selected.has('connect-brain-astra')) {
    allowed.add('GOROMBO_BRAIN_API_KEY');
    allowed.add('GOROMBO_BRAIN_BASE_URL');
    if (!owner.GOROMBO_BRAIN_API_KEY?.trim()) {
      throw Error('Astra requires private owner configuration. For public use select a card such as minimax-m3-cloud.');
    }
  }
  if (selected.has('qwen4-35b-a3b-512k-gorombo-connect')) {
    allowed.add('GOROMBO_CONNECT_API_KEY');
    allowed.add('GOROMBO_CONNECT_BASE_URL');
  }
  const settings = Object.entries(owner)
    .filter(([key, value]) => allowed.has(key) && value.trim())
    .map(([key, value]) => key + '=' + JSON.stringify(value));
  return { models, settings };
}
