import type { ResolvedProvider } from '@buddi/core';
import { defaultHttpTransport, type HttpTransport } from './transport.js';
import { signOllamaRequest } from './ollama-signing.js';
import { MAX_CONTEXT_WINDOW_TOKENS, MIN_CONTEXT_WINDOW_TOKENS } from './context-window.js';

export interface AccountModel {
  id: string;
  name: string;
  isDefault: boolean;
  /** The host says this model reasons before it answers. Only known for hosts that say (Ollama). */
  thinks?: boolean;
  /**
   * The host says whether this model takes images. Only known for hosts that
   * say (Ollama's `vision` capability). Ollama answers a text-only model
   * sent an image as if there were none, so this is the one way to know.
   */
  vision?: boolean;
  /**
   * The model does not run on the host that listed it: Ollama forwards a
   * cloud model (`remote_host`/`remote_model` in `/api/show`, an id ending
   * `-cloud` or `:cloud`) to ollama.com. Set only when true.
   */
  remote?: boolean;
  /** The host's own number for this model's window, when it says (Anthropic, the ChatGPT backend, OpenRouter, vLLM do). */
  contextWindow?: number;
  /** The host says this is an image model, not one to chat with. Only known for hosts that say (mlxh, once loaded). */
  image?: boolean;
}
export interface AccountModels {
  models: AccountModel[];
  truncated: boolean;
  /** Where the list came from, when a lister falls back: the host's answer, or buddi's built-in list (ChatGPT). */
  source?: 'provider' | 'built-in';
  /** When the gateway fetched it (ISO), so the picker can say how fresh it is. */
  fetchedAt?: string;
}

/** Only picker metadata crosses this boundary, never arbitrary provider fields. */
export function modelOptions(items: unknown[], native = false): AccountModel[] {
  const found = new Map<string, AccountModel>();
  for (const value of items) {
    if (!value || typeof value !== 'object') continue;
    const item = value as Record<string, unknown>;
    const raw = native ? item.model : item.id;
    // Google's compatible listing names models `models/gemini-…`; its chat
    // endpoint takes the bare id too, and the bare id is what every table
    // (window, price) and every picker speaks.
    const id = typeof raw === 'string' ? raw.replace(/^models\//, '') : raw;
    if (typeof id !== 'string' || !id.trim() || id.length > 150 || /[\x00-\x1f\x7f]/.test(id)) continue;
    const label = native ? item.displayName : item.display_name ?? item.name;
    const name = typeof label === 'string' && label.length <= 200 && !/[\x00-\x1f\x7f]/.test(label) ? label : id;
    // The host's own number for the window, where its list says one:
    // Anthropic's `max_input_tokens`, OpenRouter's `context_length`, vLLM's
    // `max_model_len`. `contextWindow` is this function's own output, read
    // back when a page of results is folded together.
    const window = [item.contextWindow, item.max_input_tokens, item.context_length, item.max_model_len]
      .find((v): v is number => typeof v === 'number' && Number.isInteger(v) && v >= MIN_CONTEXT_WINDOW_TOKENS && v <= MAX_CONTEXT_WINDOW_TOKENS);
    found.set(id, { id, name, isDefault: native && item.isDefault === true, ...(window !== undefined ? { contextWindow: window } : {}) });
  }
  return [...found.values()];
}

/** What a listing asks for beyond the list itself. */
export interface ListModelsOptions {
  /**
   * Ask an Ollama host what each model can do (one `/api/show` per model).
   * On by default, for the picker; a background refresh of the windows turns
   * it off, since the sweep says nothing about a window.
   */
  capabilities?: boolean;
  /**
   * Ask only about these models, even when `capabilities` is false: the
   * background refresh asks about the models agents actually use, so whether
   * they take images is known without the picker being opened.
   */
  capabilitiesFor?: readonly string[];
}

/** Discovery is metadata only: no completion, prompt, or credential fallback. */
export async function listProviderModels(provider: ResolvedProvider, transport: HttpTransport = defaultHttpTransport, options: ListModelsOptions = {}): Promise<AccountModels> {
  const anthropic = provider.kind === 'anthropic';
  const headers: Record<string, string> = { accept: 'application/json' };
  if (anthropic) {
    headers['anthropic-version'] = '2023-06-01';
    if (provider.credentialKind === 'subscription-token') {
      headers.authorization = `Bearer ${provider.secret}`;
      headers['anthropic-beta'] = 'oauth-2025-04-20';
    } else headers['x-api-key'] = provider.secret;
  } else if (provider.secret) headers.authorization = `Bearer ${provider.secret}`;
  const endpoint = provider.baseUrl.replace(/\/+$/, '') + (anthropic ? '/v1/models' : '/models');
  const models: AccountModel[] = [];
  const seen = new Set<string>();
  let cursor: string | undefined;
  const signal = AbortSignal.timeout(20_000);
  for (let page = 0; page < 10; page++) {
    const url = new URL(endpoint);
    if (anthropic) url.searchParams.set('limit', '100');
    if (cursor) url.searchParams.set(anthropic ? 'after_id' : 'after', cursor);
    const signed = provider.deviceKey ? signOllamaRequest('GET', url.toString(), provider.deviceKey) : null;
    const response = await transport(signed?.url ?? url.toString(), {
      method: 'GET', headers: signed ? { ...headers, authorization: signed.authorization } : headers, signal, maxBytes: 2 * 1024 * 1024,
    });
    if (!response.ok) throw Object.assign(new Error('Could not retrieve the provider model list.'), { status: response.status });
    const data = await response.json();
    if (!data || !Array.isArray(data.data)) throw new Error('Invalid provider model list.');
    models.push(...modelOptions(data.data));
    if (models.length > 1000) return { models: modelOptions(models).slice(0, 1000), truncated: true };
    if (data.has_more !== true) {
      const found = modelOptions(models);
      const only = options.capabilitiesFor ? new Set(options.capabilitiesFor) : undefined;
      if (options.capabilities === false && !only?.size) return { models: found, truncated: false };
      return { models: await withCapabilities(provider, found, transport, signal, options.capabilities === false ? only : undefined), truncated: false };
    }
    if (typeof data.last_id !== 'string' || data.last_id.length > 2048 || seen.has(data.last_id)) throw new Error('Invalid model pagination.');
    cursor = data.last_id as string; seen.add(cursor);
  }
  return { models: modelOptions(models), truncated: true };
}

/** How many models a capability sweep will ask about; past this the tag is simply absent. */
const CAPABILITY_SWEEP_MAX = 40;

/**
 * Ask a compatible host what each model can do, where the host has a way to
 * say. Ollama does (`POST /api/show` beside its `/v1`), and answers with a
 * capability list that names `thinking`. Anything that fails, times out or
 * answers in another shape leaves the model untagged: this is a hint for a
 * picker, not a fact the run depends on.
 */
async function withCapabilities(
  provider: ResolvedProvider,
  models: AccountModel[],
  transport: HttpTransport,
  signal: AbortSignal,
  only?: ReadonlySet<string>,
): Promise<AccountModel[]> {
  const asked = only ? models.filter((m) => only.has(m.id)) : models;
  if (provider.kind !== 'openai' || !provider.compatible || asked.length === 0 || asked.length > CAPABILITY_SWEEP_MAX) return models;
  const root = provider.baseUrl.replace(/\/+$/, '').replace(/\/v1$/, '');
  if (root === provider.baseUrl.replace(/\/+$/, '')) return models;
  /*
   * Only Ollama gets the sweep. Another host that routes requests by their
   * `model` (mlxh's manager does) would load a worker for every model asked
   * about, image models and 27B ones included, to answer a question it
   * cannot answer. A device key means Ollama Cloud; otherwise the host has
   * to say it is Ollama first, on `/api/version`, which mlxh does not serve.
   */
  if (!provider.deviceKey && !(await isOllamaHost(root, transport, signal))) return models;
  const tagged = await Promise.all(models.map(async (model) => {
    if (only && !only.has(model.id)) return model;
    try {
      const signed = provider.deviceKey ? signOllamaRequest('POST', `${root}/api/show`, provider.deviceKey) : null;
      const response = await transport(signed?.url ?? `${root}/api/show`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', accept: 'application/json', ...(signed ? { authorization: signed.authorization } : {}) },
        body: JSON.stringify({ model: model.id }),
        signal,
        maxBytes: 4 * 1024 * 1024,
      });
      if (!response.ok) return model;
      const data = await response.json();
      const capabilities = Array.isArray(data?.capabilities) ? (data.capabilities as unknown[]) : null;
      if (!capabilities) return model;
      const remote = isCloudModelId(model.id) || nonEmpty(data?.remote_host) || nonEmpty(data?.remote_model);
      return { ...model, thinks: capabilities.includes('thinking'), vision: capabilities.includes('vision'), ...(remote ? { remote: true } : {}) };
    } catch {
      return model;
    }
  }));
  return tagged;
}

/** An Ollama model id that names a cloud model ("gpt-oss:120b-cloud", "kimi-k2:cloud"): it runs on ollama.com, not here. */
export function isCloudModelId(id: string): boolean {
  return /[-:]cloud$/i.test(id.trim());
}

function nonEmpty(value: unknown): boolean {
  return typeof value === 'string' && value.trim() !== '';
}

/** Does `GET /api/version` answer the way Ollama does? Anything else is not Ollama. */
async function isOllamaHost(root: string, transport: HttpTransport, signal: AbortSignal): Promise<boolean> {
  try {
    const response = await transport(`${root}/api/version`, { method: 'GET', headers: { accept: 'application/json' }, signal, maxBytes: 64 * 1024 });
    if (!response.ok) return false;
    const data = await response.json();
    return typeof data?.version === 'string';
  } catch {
    return false;
  }
}
