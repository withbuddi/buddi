import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import {
  GEMINI_BASE_URL, GEMINI_KEY_URL, OLLAMA_CLOUD_ACCOUNT_URL, isMlxhAccount, accountBaseUrl, accountCapabilities, accountModelProblem, accountProtocol, createVault, providerFromEnv,
  putOwnerSecret, registerSecretDestination, scrubText, scrubValueFrom, resolveProviderAccount, useOwnerSecret, vaultState,
  type AgentCatalog, type AgentFrontmatter, type BuddiHost,
  type LoadAgentCatalogOptions, type ProviderAccount, type ProviderAccountsAccess, type ProviderRef, type ResolvedProvider, type Vault,
} from '@buddi/core';
import { ProviderError, contextWindowInfo, isCloudModelId, createProvider, providerCapabilities, listProviderModels, readAnthropicTokens, reportedContextWindow, readCodexTokens, type AccountModel, type AccountModels, type CompletionResponse, type ListModelsOptions, type OllamaConnectProtocol, type RuntimeProvider } from '@buddi/runtime';
import type { Pool } from 'pg';
import { z } from 'zod';
import { providerDiagnostic, type DiagnosticContext, type ProviderDiagnostic } from './provider-diagnostics.js';
import { clearLimit, dailyLimitError, limitFromError, limitOn, loadLimits, recordLimit, type AccountRateLimit } from './account-limits.js';
import { CodexAccounts, type CodexAccountAccess } from './codex-accounts.js';
import { AnthropicAccounts } from './anthropic-accounts.js';
import { OllamaAccounts, deviceView, readOllamaDevice, type OllamaDeviceView } from './ollama-accounts.js';
import { SIGNIN_HIDDEN, subscriptionSignIns } from './subscription-signins.js';
import { mlxhBaseUrl, mlxhLimitOf, mlxhWindow, probeMlxh } from './mlxh.js';
import { ACCOUNTS_PROVIDER_KIND, accountsProviderDestination, deleteAccountSecret, ownerSecretVault } from './owner-secrets.js';

/** Who answered, in the owner's words, for the diagnostic sentence. */
function diagnosticContext(row: Pick<ProviderAccount, 'kind' | 'baseUrl' | 'label'>): DiagnosticContext {
  const trim = (url: string): string => url.replace(/\/+$/, '');
  const gemini = row.kind === 'openai-compatible' && trim(row.baseUrl) === trim(GEMINI_BASE_URL);
  const provider = gemini ? 'Google' : isMlxhAccount(row) ? 'mlxh' : row.kind === 'anthropic' ? 'Anthropic' : row.kind === 'openai' ? 'OpenAI' : row.kind === 'codex' ? 'ChatGPT'
    : row.label && row.label !== 'probe' ? row.label : undefined;
  return { provider, gemini };
}

type Row = ProviderAccount & { secretRef: string | null; legacyEnv: string | null; deleting: boolean; reportedContextWindows: Record<string, unknown> | null; mlxhPromptLimit: number | null; modelVision: Record<string, unknown> | null; modelRefusals: Record<string, unknown> | null };
/** At most this many models' windows are kept per account. */
const REPORTED_WINDOWS_MAX = 1000;

/**
 * Whether one of an account's models takes images, as the host last said
 * (Ollama's `vision` capability): `sees`, `blind`, or `remote` (it sees, but
 * Ollama forwards it to its cloud, so an image sent to it leaves the
 * machine). A model that turned an image down in a run is kept apart
 * (`model_refusals`, `refusedRecently`).
 */
export type ModelVision = 'sees' | 'blind' | 'remote';

/** How long a model that turned an image down is sent none, unless the owner saves or tests its account first. */
export const REFUSAL_TTL_MS = 7 * 24 * 60 * 60_000;

/** Whether a kept refusal map says this model turned an image down within `REFUSAL_TTL_MS` of `now`. */
export function refusedRecently(map: Record<string, unknown> | null | undefined, model: string, now = Date.now()): boolean {
  const at = map?.[model];
  if (typeof at !== 'string') return false;
  const when = Date.parse(at);
  return Number.isFinite(when) && now - when < REFUSAL_TTL_MS;
}

/** A model on this machine that can look at a picture (`localVisionModels`). */
export interface LocalVisionModel {
  accountId: string;
  label: string;
  baseUrl: string;
  model: string;
  /** The account's default model. */
  isDefault: boolean;
}

/** What a kept map says of one model, or undefined when nothing was learned. */
export function modelVisionOf(map: Record<string, unknown> | null | undefined, model: string): ModelVision | undefined {
  const value = map?.[model];
  return value === 'sees' || value === 'blind' || value === 'remote' ? value : undefined;
}

/** Where the window shown for an account's default model came from. */
export type DetectedContextWindowSource = 'provider' | 'table' | 'default' | 'mlxh';
/** The kinds whose model list can say a window and that a background refresh asks. */
const WINDOW_REFRESH_KINDS = new Set(['anthropic', 'openai-compatible']);

type Binding = { agentId: string; accountId: string; model: string };
/**
 * One connection test: the sentence the owner reads, and what it was made of.
 * `detail` is the provider's own words on a failure, scrubbed of the key and
 * every stored secret — read only under Details, never as the sentence.
 */
type TestResult = ProviderDiagnostic & {
  checkedAt: string;
  model?: string;
  reply?: string;
  elapsedMs?: number;
  tokens?: number;
  billing?: 'key' | 'plan' | null;
  detail?: string | null;
};
/** The one prompt a connection test sends: short, fixed, no conversation, no tools. */
export const READY_PROMPT = 'Reply with the single word: ready';
const columns = `id, label, kind, auth, base_url as "baseUrl", default_model as "defaultModel",
  context_window_tokens as "contextWindowTokens", reported_context_windows as "reportedContextWindows", mlxh_prompt_limit as "mlxhPromptLimit", model_vision as "modelVision", model_refusals as "modelRefusals",
  enabled, deleting, revision, secret_ref as "secretRef", legacy_env as "legacyEnv"`;
const saveSchema = z.object({
  id: z.string().min(1).max(100).optional(), revision: z.number().int().positive().optional(),
  label: z.string().trim().min(1).max(100), kind: z.enum(['anthropic', 'openai', 'openai-compatible', 'codex']),
  auth: z.enum(['api-key', 'none', 'chatgpt', 'anthropic-oauth', 'device-key']),
  baseUrl: z.string().trim().max(2048).optional(), defaultModel: z.string().trim().min(1).max(150),
  enabled: z.boolean(), secret: z.string().trim().min(1).max(16384).optional(),
  /**
   * What this endpoint's models actually hold, when the owner knows better
   * than the runtime's table — a local host serves whatever `num_ctx` it was
   * started with, under the same model name either way. Null or absent leaves
   * the table in charge, which is the answer for almost everyone.
   */
  contextWindowTokens: z.number().int().min(8_000).max(2_000_000).nullable().optional(),
}).strict();
const probeSchema = z.object({
  kind: z.enum(['anthropic', 'openai', 'openai-compatible']),
  auth: z.enum(['api-key', 'none']),
  baseUrl: z.string().trim().max(2048).optional(),
  secret: z.string().trim().min(1).max(16384).optional(),
}).strict();
// Anthropic's old variables are not read any more (migration 053 removed
// their accounts); OpenAI's key is still migrated into a named account.
const legacy = [
  { id: 'legacy-openai-api', name: 'OPENAI_API_KEY', label: 'OpenAI — existing API key', kind: 'openai', auth: 'api-key' },
] as const;

export type LegacyAccount = (typeof legacy)[number];

/**
 * The legacy accounts this environment actually has a credential for.
 *
 * A packaged install has none of these variables, and an account named after a
 * variable nobody set is a ghost: it shows up in Settings and in the wizard,
 * it can never be made to work, and the first thing a new owner sees is a
 * model account that is a lie. So the one-shot migration seeds an account only
 * where the variable is set and non-empty — a checkout that exports them is
 * migrated exactly as before, and a fresh install starts with zero accounts
 * until the owner adds one.
 */
export function legacyAccountsToSeed(env: NodeJS.ProcessEnv): readonly LegacyAccount[] {
  return legacy.filter((item) => (env[item.name] ?? '').trim() !== '');
}

export class ProviderAccountError extends Error {
  constructor(readonly status: number, message: string) { super(message); }
}

/** Owner-only service. No account credentials are exposed as tools or put in env. */
export class ProviderAccounts {
  readonly vault: Vault | undefined;
  readonly codex: CodexAccounts | undefined;
  readonly anthropic: AnthropicAccounts | undefined;
  readonly ollama: OllamaAccounts | undefined;
  #devices = new Map<string, OllamaDeviceView>();
  #tokenInfo = new Map<string, { tokenExpiresAt: string; reconnectRequired: boolean }>();
  #rows = new Map<string, Row>();
  #bindings = new Map<string, Binding>();
  #configured = new Map<string, boolean>();
  #tests = new Map<string, TestResult>();
  /** The account revision each kept test result was made against. */
  #testedRevision = new Map<string, number>();
  #testing = new Set<string>();
  /** Limits a provider set on an account, as of the last load or call. */
  #limits = new Map<string, AccountRateLimit>();
  #codexReleased = new Map<string, Promise<void>>();
  #tail: Promise<unknown> = Promise.resolve();
  #modelLists = new Map<string, { revision: number; until: number; value: AccountModels }>();
  /** In-flight listings by account version, for an ordinary call to join. */
  #modelRequests = new Map<string, Promise<AccountModels>>();
  #windowRefreshes = new Map<string, Promise<void>>();
  /**
   * The publish rule for listings: each takes a ticket when it starts, and
   * publishes (cache, windows) only if no listing started later has published
   * for the account. Newest started wins; an older one finishing late returns
   * its list to its own callers and publishes nothing.
   */
  #tickets = 0;
  #published = new Map<string, number>();
  /** Window writes, one at a time per account, so the newest also lands last. */
  #windowWrites = new Map<string, Promise<void>>();
  /**
   * Ask the provider for its windows in the background after a credential is
   * saved or signed in. The serving gateway turns it on (`refreshWindows`); a
   * one-off CLI command and a test leave it off, so neither starts a list it
   * will not wait for.
   */
  #refreshWindows = false;
  /** The vault the OAuth adapters see, with account names translated onto owner secrets. */
  readonly accountVault: Vault | undefined;
  constructor(readonly deps: {
    pool: Pick<Pool, 'query' | 'connect'>; env: NodeJS.ProcessEnv;
    catalog: () => AgentCatalog; reload: () => void; vault?: Vault;
    /** Replaces the one ready prompt in tests: a recorded answer, or a recorded refusal thrown. */
    test?: (resolved: ResolvedProvider) => Promise<CompletionResponse | void>;
    listModels?: typeof listProviderModels;
    /** mlxh's read-only probe, replaceable in tests. */
    probeMlxh?: typeof probeMlxh;
    /** The one signed `/api/me` call and the device name, replaceable in tests. */
    ollama?: { protocol?: OllamaConnectProtocol; deviceName?: () => string; now?: () => number };
  }) {
    this.vault = deps.vault ?? createVault({ env: deps.env });
    // The account credentials are owner secrets bound to `accounts.provider`
    // (docs/owner-secrets.md §3, §7): the destination is registered here,
    // where the accounts live, and the adapters read and write through names
    // translated onto the owner secrets the adoption saved. buddi's own keys
    // (the legacy accounts' environment variables) pass through untouched.
    if (this.vault) {
      this.accountVault = ownerSecretVault(this.vault, this.deps.pool);
      registerSecretDestination('accounts', accountsProviderDestination(
        async (id) => {
          const { rows } = await this.deps.pool.query(`select 1 from core.provider_accounts where id = $1`, [id]);
          return rows.length > 0;
        },
        (id) => {
          const row = this.#rows.get(id);
          return row === undefined ? 'a provider account' : `the model account “${row.label}”`;
        },
      ));
    }
    if (subscriptionSignIns(deps.env).codex && this.accountVault) this.codex = new CodexAccounts({ vault: this.accountVault });
    if (this.accountVault) this.anthropic = new AnthropicAccounts(this.accountVault);
    if (this.accountVault) this.ollama = new OllamaAccounts(this.accountVault, deps.ollama?.protocol, deps.ollama?.now, deps.ollama?.deviceName);
  }

  get anthropicOAuthEnabled() { return subscriptionSignIns(this.deps.env).claude && !!this.anthropic; }

  async initialize(): Promise<void> {
    // One atomic, restart-safe migration. Never rewrites private agent files or
    // copies a secret into SQL. Missing credentials still get a stable account.
    const client = await this.deps.pool.connect();
    try {
      await client.query('begin');
      await client.query("select pg_advisory_xact_lock(hashtext('buddi-provider-accounts-migration'))");
      const done = await client.query("select name from core.provider_account_migrations where name='legacy-v1'");
      if (!done.rows.length) {
        const removed = await client.query('select name from core.provider_credential_state where removed=true');
        const seeding = legacyAccountsToSeed(this.deps.env);
        for (const item of seeding) {
          const ref = providerFromEnv(this.deps.env, undefined, item.kind);
          await client.query(`insert into core.provider_accounts
            (id,label,kind,auth,base_url,default_model,secret_ref,legacy_env,enabled)
            values ($1,$2,$3,$4,$5,$6,$7,$7,$8) on conflict (id) do nothing`,
          [item.id, item.label, item.kind, item.auth, accountBaseUrl(item.kind), ref.model, item.name,
            !removed.rows.some(r => r.name === item.name)]);
        }
        for (const summary of this.deps.catalog().list()) {
          const agent = this.deps.catalog().get(summary.id)!;
          const account = seeding.find(l => l.name === agent.provider.credential.env);
          if (account) await client.query(`insert into core.agent_provider_accounts (agent_id,account_id,model)
            values ($1,$2,$3) on conflict (agent_id) do nothing`, [agent.id, account.id, agent.model]);
        }
        await client.query("insert into core.provider_account_migrations (name) values ('legacy-v1')");
      }
      await client.query('commit');
    } catch (error) { await client.query('rollback'); throw error; }
    finally { client.release(); }
    await this.load();
  }

  /**
   * Whether the credential is there, not a recorded use: `load()` runs this for
   * every account on every reload, and a delivered use row per account per
   * reload would be noise. The real deliveries go through `#usableSecret`,
   * which records them (owner-secrets §7).
   */
  async #secret(row: Row): Promise<string | null> {
    if (row.auth === 'none') return null;
    try {
      const value = row.secretRef ? await this.accountVault?.get(row.secretRef) : null;
      // Only a migrated account may use its original, explicitly named env.
      // Rotation clears legacyEnv; disable/delete never rediscovers another key.
      return value ?? (row.legacyEnv ? this.deps.env[row.legacyEnv]?.trim() || null : null);
    } catch { throw new ProviderAccountError(409, 'The credential vault is unavailable or locked. Unlock it on the host and retry.'); }
  }

  async load(): Promise<void> {
    const result = await this.deps.pool.query(`select ${columns} from core.provider_accounts order by created_at,id`);
    const bindings = await this.deps.pool.query('select agent_id as "agentId", account_id as "accountId", model from core.agent_provider_accounts');
    const configured = new Map<string, boolean>();
    this.#tokenInfo.clear();
    this.#devices.clear();
    for (const row of result.rows as Row[]) {
      try {
        const raw = await this.#secret(row);
        configured.set(row.id, row.auth === 'none' || !!raw);
        if (row.auth === 'device-key') {
          // Configured means connected: a key nobody pressed Connect for signs nothing useful.
          const device = raw ? readOllamaDevice(raw) : null;
          configured.set(row.id, !!device?.connectedAt);
          if (device) this.#devices.set(row.id, deviceView(device));
        }
        if (row.auth === 'anthropic-oauth' && raw) {
          const tokens = readAnthropicTokens(raw);
          this.#tokenInfo.set(row.id, { tokenExpiresAt: new Date(tokens.expiresAt).toISOString(), reconnectRequired: tokens.state !== 'ready' });
        }
        if (row.kind === 'codex' && raw) {
          const tokens = readCodexTokens(raw);
          this.#tokenInfo.set(row.id, { tokenExpiresAt: new Date(tokens.expiresAt).toISOString(), reconnectRequired: tokens.state !== 'ready' });
        }
      }
      catch { configured.set(row.id, false); }
    }
    this.#rows = new Map(result.rows.map((r: Row) => [r.id, r]));
    this.#bindings = new Map(bindings.rows.map((b: Binding) => [b.agentId, b]));
    // A database from before the limits table answers nothing, not an error.
    this.#limits = await loadLimits(this.deps.pool).catch(() => new Map<string, AccountRateLimit>());
    this.#configured = configured;
    this.deps.reload();
  }

  refresh(): Promise<void> { return this.#serial(() => this.load()); }

  /**
   * Does an agent with this id exist now? A catalog that cannot answer counts
   * as yes: better an account that looks in use than a model choice lost.
   */
  #agentExists(agentId: string): boolean {
    try { return this.deps.catalog().get(agentId) !== undefined; } catch { return true; }
  }

  selection: NonNullable<LoadAgentCatalogOptions['providerSelection']> = (agent: AgentFrontmatter) => {
    const binding = this.#bindings.get(agent.id);
    const row = binding && this.#rows.get(binding.accountId);
    const provider: ProviderRef = row ? {
      kind: accountProtocol(row.kind), model: binding!.model, accountId: row.id,
      credential: { kind: row.auth === 'anthropic-oauth' ? 'subscription-token' : 'api-key', env: row.secretRef ?? 'NO_CREDENTIAL' },
    } as ProviderRef : { ...providerFromEnv(this.deps.env, agent.model, agent.provider), accountId: binding?.accountId ?? '' };
    const issue = !row ? 'Choose a provider account for this agent in Settings → Agents.'
      : row.kind === 'codex' && !this.codex ? SIGNIN_HIDDEN.codex
      : row.auth === 'anthropic-oauth' && !this.anthropicOAuthEnabled ? SIGNIN_HIDDEN.claude
      : !row.enabled ? `Provider account “${row.label}” is disabled.`
      : row.auth === 'device-key' && !this.#configured.get(row.id) ? `Connect Ollama for “${row.label}” in Settings → Model accounts.`
      : !this.#configured.get(row.id) ? `Provider account “${row.label}” needs a credential or vault access.`
      : accountModelProblem(row.kind, binding!.model);
    return { provider, availability: issue ? { ok: false, problem: { code: 'missing-credential', message: issue } } : { ok: true } };
  };

  view(ownerSession?: string) {
    return {
      vault: { kind: this.vault?.kind ?? 'none', ...vaultState({ env: this.deps.env }) },
      codexEnabled: !!this.codex,
      anthropicOAuthEnabled: this.anthropicOAuthEnabled,
      // The Gemini preset's address and key page, as data: the bundle names no host.
      gemini: { baseUrl: GEMINI_BASE_URL, keyUrl: GEMINI_KEY_URL },
      accounts: [...this.#rows.values()].map(({ secretRef: _secret, legacyEnv: _env, deleting, reportedContextWindows, mlxhPromptLimit, modelVision: _vision, modelRefusals: _refusals, ...row }) => {
        // The provider's own number for the default model when its model list
        // said one, else what the runtime would assume from the name, so the
        // field can show it as a placeholder instead of a blank.
        const reported = reportedContextWindow(reportedContextWindows, row.defaultModel);
        // mlxh refuses a prompt over its max_prompt_tokens: that limit is the
        // window (its default until a probe said one), unless it is turned off.
        const mlxh = isMlxhAccount(row, mlxhBaseUrl(this.deps.env));
        const limit = mlxh ? mlxhLimitOf(mlxhPromptLimit) : null;
        // The table's answer says whether it knew the model or assumed 128k.
        const known = contextWindowInfo(row.defaultModel, row.kind === 'codex' ? 'openai' : row.kind);
        const [detectedContextWindowTokens, detectedContextWindowSource]: [number, DetectedContextWindowSource] =
          limit !== null ? [limit, 'mlxh']
          : reported !== undefined ? [reported, 'provider']
          : [known.tokens, known.source === 'default' ? 'default' : 'table'];
        return {
        ...row, configured: this.#configured.get(row.id) ?? false,
        detectedContextWindowTokens, detectedContextWindowSource, mlxh,
        removalPending: deleting,
        refreshable: row.kind === 'codex' || row.auth === 'anthropic-oauth', tokenExpiresAt: null, subscriptionRenewsAt: null,
        ...(row.auth === 'anthropic-oauth' ? { ...this.#tokenInfo.get(row.id), login: this.anthropic?.view(row.id, row.revision, ownerSession) ?? null } : {}),
        ...(row.kind === 'codex' ? { ...this.#tokenInfo.get(row.id), login: this.codex?.view(row.id) ?? null } : {}),
        ...(row.auth === 'device-key' ? { device: this.#devices.get(row.id) ?? null, login: this.ollama?.view(row.id, row.revision, ownerSession) ?? null } : {}),
        assignedAgents: [...this.#bindings.values()].filter(b => b.accountId === row.id && this.#agentExists(b.agentId)).map(b => b.agentId),
        test: this.#tests.get(row.id) ?? null,
        rateLimit: this.rateLimit(row.id),
        };
      }),
      bindings: [...this.#bindings.values()],
    };
  }

  #serial<T>(fn: () => Promise<T>): Promise<T> {
    const pending = this.#tail.then(fn, fn); this.#tail = pending.catch(() => {}); return pending;
  }
  async #row(id: string): Promise<Row> {
    const result = await this.deps.pool.query(`select ${columns} from core.provider_accounts where id=$1`, [id]);
    if (!result.rows[0]) throw new ProviderAccountError(404, 'Provider account not found.');
    return result.rows[0];
  }

  async models(id: string, refresh = false): Promise<AccountModels> {
    const row = await this.#row(id);
    if (!row.enabled || row.deleting) throw new ProviderAccountError(409, 'Enable this account before loading models.');
    const cached = this.#modelLists.get(id);
    if (!refresh && cached?.revision === row.revision && cached.until > Date.now()) return cached.value;
    const key = `${id}:${row.revision}`;
    // An ordinary call joins one in flight; a forced one makes its own
    // listing, whose write replaces the windows, and later calls join it.
    const existing = refresh ? undefined : this.#modelRequests.get(key);
    if (existing) return existing;
    const ticket = ++this.#tickets;
    let pending!: Promise<AccountModels>;
    pending = (async () => {
      try {
        const listed = await this.#list(row);
        const current = await this.#row(id);
        if (current.revision !== row.revision || !current.enabled || current.deleting) throw new ProviderAccountError(409, 'Account changed. Refresh models again.');
        const value = { ...listed.value, fetchedAt: new Date().toISOString() };
        if (this.#claim(id, ticket)) {
          this.#modelLists.set(id, { revision: row.revision, until: Date.now() + 60_000, value });
          await this.#publishWindows(id, ticket, row.revision, listed, refresh);
        }
        return value;
      } catch (error) {
        if (error instanceof ProviderAccountError) throw error;
        const diagnostic = providerDiagnostic(error, diagnosticContext(row));
        throw new ProviderAccountError(502, `Could not load models. ${diagnostic.message} You can still enter a custom model.`);
      } finally { if (this.#modelRequests.get(key) === pending) this.#modelRequests.delete(key); }
    })();
    this.#modelRequests.set(key, pending);
    return pending;
  }

  /**
   * One account's model list: `value` for the picker, `windows` as the host
   * listed them (only its own numbers, never buddi's table), and mlxh's limit
   * when its probe answered (null when the limit is off).
   */
  async #list(row: Row, options?: ListModelsOptions): Promise<{ value: AccountModels; windows: AccountModels; hostLimit?: number | null }> {
    if (row.kind === 'codex') {
      if (!this.codex) throw new ProviderAccountError(409, SIGNIN_HIDDEN.codex);
      const lease = await this.#codexAccess(row);
      try { const value = await this.codex.models(lease.access); return { value, windows: value }; } finally { await lease.release(); }
    }
    const secret = await this.#usableSecret(row);
    if (row.auth !== 'none' && !secret) throw new ProviderAccountError(409, 'Save or connect this account’s credential before loading models.');
    const list = this.deps.listModels ?? listProviderModels;
    const resolved = resolveProviderAccount(row, row.defaultModel, secret);
    const listed = await (options ? list(resolved, undefined, options) : list(resolved));
    if (!isMlxhAccount(row, mlxhBaseUrl(this.deps.env))) return { value: listed, windows: listed };
    const detailed = await this.#mlxhDetails(row, listed);
    return { value: detailed.list, windows: listed, ...(detailed.limit !== undefined ? { hostLimit: detailed.limit } : {}) };
  }

  /**
   * The one place an account's identity change lands: a new key, a new
   * address, a Claude sign-in finished or signed out, Ollama connected or
   * disconnected, ChatGPT signed in again or out. What the old endpoint's list
   * said (its windows, mlxh's limit) is no longer this account's to go by, so
   * it goes; once the gateway is serving, the new endpoint is asked for its
   * own in the background, its failure silent (the table answers meanwhile).
   * Called after the change is written and loaded.
   */
  async #endpointChanged(id: string): Promise<void> {
    this.#modelLists.delete(id);
    // No listing started before this may publish after it.
    this.#published.set(id, ++this.#tickets);
    await this.deps.pool.query(`update core.provider_accounts set reported_context_windows='{}'::jsonb, mlxh_prompt_limit=null, model_vision='{}'::jsonb, model_refusals='{}'::jsonb where id=$1`, [id]);
    const live = this.#rows.get(id);
    if (!live) return;
    this.#rows.set(id, { ...live, reportedContextWindows: {}, mlxhPromptLimit: null, modelVision: {}, modelRefusals: {} });
    if (this.#refreshWindows && this.#reportsWindows(live)) void this.#windowsOnly(live).catch(() => {});
  }

  /**
   * Is this account worth asking for its windows? Enabled, of a kind whose
   * list can say one, with a credential. A ChatGPT account says its windows
   * too, once its sign-in says it is connected.
   */
  #reportsWindows(row: Row): boolean {
    if (!row.enabled || row.deleting) return false;
    if (row.kind === 'codex') return this.codex?.view(row.id)?.state === 'connected';
    return WINDOW_REFRESH_KINDS.has(row.kind) && this.#configured.get(row.id) === true;
  }

  /**
   * A full listing for the windows alone, nothing cached for the picker, one
   * at a time per account version. The capability sweep (a request per model
   * on an Ollama host) is the picker's, except on an Ollama on this machine,
   * where it is cheap and is how an installed vision model no agent uses is
   * found for describing images; elsewhere only the models agents use are
   * asked.
   */
  #windowsOnly(seen: Row): Promise<void> {
    const key = `${seen.id}:${seen.revision}`;
    const running = this.#windowRefreshes.get(key);
    if (running) return running;
    const ticket = ++this.#tickets;
    const pending = (async () => {
      const row = await this.#row(seen.id);
      if (!this.#reportsWindows(row)) return;
      // No sweep of every model, but the ones agents use are asked whether
      // they take images: Ollama ignores an image a text-only model is sent.
      const used = [...new Set([row.defaultModel, ...[...this.#bindings.values()].filter((b) => b.accountId === row.id).map((b) => b.model)])];
      const sweep = row.auth !== 'device-key' && isLocalAccount(row);
      const listed = await this.#list(row, sweep ? { capabilities: true } : { capabilities: false, capabilitiesFor: used });
      if (this.#claim(row.id, ticket)) await this.#publishWindows(row.id, ticket, row.revision, listed, true);
    })().finally(() => { this.#windowRefreshes.delete(key); });
    this.#windowRefreshes.set(key, pending);
    return pending;
  }

  /** May this listing publish? Only when no listing started after it already has. */
  #claim(id: string, ticket: number): boolean {
    if (ticket <= (this.#published.get(id) ?? 0)) return false;
    this.#published.set(id, ticket);
    return true;
  }

  /**
   * Write a listing's windows, after any write already queued for the
   * account, and only while it is still the newest published one and the
   * account is the version it listed. Failures are silent: the table answers.
   */
  #publishWindows(id: string, ticket: number, revision: number, listed: { windows: AccountModels; hostLimit?: number | null }, replace: boolean): Promise<void> {
    const next = (this.#windowWrites.get(id) ?? Promise.resolve()).then(async () => {
      if (this.#published.get(id) !== ticket) return;
      const current = await this.#row(id);
      if (current.revision !== revision || !current.enabled || current.deleting) return;
      await this.#rememberWindows(current, listed, replace);
      const said = (m: AccountModel): ModelVision => (!m.vision ? 'blind' : m.remote || isCloudModelId(m.id) ? 'remote' : 'sees');
      await this.#rememberVision(id, revision, Object.fromEntries(listed.windows.models
        .filter((m) => typeof m.vision === 'boolean').map((m) => [m.id, said(m)] as const)),
      // A full listing says which models are there at all: one gone from it is forgotten.
      replace && !listed.windows.truncated ? new Set(listed.windows.models.map((m) => m.id)) : undefined);
    }).catch(() => {});
    this.#windowWrites.set(id, next);
    return next;
  }

  /**
   * Once at gateway start: every enabled Anthropic and compatible account
   * with a credential lists its models in the background, so an account
   * saved before the provider's number was kept gets it without the picker.
   * Fire-and-forget, failures silent. From here on, a saved credential or a
   * finished sign-in does the same for its account.
   */
  refreshWindows(): void {
    this.#refreshWindows = true;
    for (const row of this.#rows.values()) {
      if (WINDOW_REFRESH_KINDS.has(row.kind) && this.#reportsWindows(row)) void this.#windowsOnly(row).catch(() => {});
    }
  }

  /**
   * mlxh's list names models and nothing else. Its `/mlxh/info` says how long
   * a prompt it takes (`max_prompt_tokens`, a 400 past it) and which loaded
   * workers are image models; both go on the picker's list, and the limit is
   * kept for the account (`limit`; undefined when mlxh did not answer).
   */
  async #mlxhDetails(row: Row, list: AccountModels): Promise<{ list: AccountModels; limit?: number | null }> {
    const probe = await (this.deps.probeMlxh ?? probeMlxh)({ baseUrl: row.baseUrl });
    if (!probe.running) return { list };
    const window = mlxhWindow(probe);
    const kinds = new Map(probe.models.map((m) => [m.id, m.kind]));
    return {
      limit: window,
      list: {
        ...list,
        models: list.models.map((m) => {
          // The limit is what the host enforces, so it beats any number the
          // list carried; with the limit off, the list's own number if any.
          const contextWindow = window ?? m.contextWindow;
          return { ...m, ...(contextWindow !== undefined ? { contextWindow } : {}), ...(kinds.get(m.id) === 'image' ? { image: true } : {}) };
        }),
      },
    };
  }

  /**
   * Keep the windows the host's own model list reported, so the account page
   * and the transcript budget can use its number instead of a guess from the
   * model name. A forced, full listing replaces what earlier ones said (a
   * model gone from the list, or a number it no longer says, goes too); any
   * other is merged over them. mlxh's limit goes in its own column
   * (`mlxh_prompt_limit`, 0 when off), never in the map.
   */
  async #rememberWindows(row: Row, listed: { windows: AccountModels; hostLimit?: number | null }, replace: boolean): Promise<void> {
    const full = replace && !listed.windows.truncated;
    const found = listed.windows.models.filter(m => typeof m.contextWindow === 'number');
    const before = row.reportedContextWindows ?? {};
    const merged = new Map<string, number>();
    if (!full) {
      for (const [model, tokens] of Object.entries(before)) {
        if (typeof tokens === 'number' && Number.isFinite(tokens)) merged.set(model, tokens);
      }
    }
    // Fresh entries go last, so the cap drops the oldest.
    for (const m of found) { merged.delete(m.id); merged.set(m.id, m.contextWindow!); }
    const entries = [...merged.entries()];
    const capped: Record<string, number> = Object.fromEntries(entries.slice(Math.max(0, entries.length - REPORTED_WINDOWS_MAX)));
    const limit = listed.hostLimit === undefined ? null : listed.hostLimit ?? 0;
    if (JSON.stringify(capped) === JSON.stringify(before) && (limit === null || limit === row.mlxhPromptLimit)) return;
    // Only onto the account version the listing was made for: a key or an
    // address changed meanwhile, and these are another endpoint's numbers.
    const { rows } = await this.deps.pool.query(
      `update core.provider_accounts set reported_context_windows=$2::jsonb, mlxh_prompt_limit=coalesce($3::integer, mlxh_prompt_limit)
        where id=$1 and revision=$4 and enabled and not deleting
        returning reported_context_windows as "reportedContextWindows", mlxh_prompt_limit as "mlxhPromptLimit"`,
      [row.id, JSON.stringify(capped), limit, row.revision]);
    const live = this.#rows.get(row.id);
    if (rows[0] && live) this.#rows.set(row.id, { ...live, reportedContextWindows: rows[0].reportedContextWindows, mlxhPromptLimit: rows[0].mlxhPromptLimit });
  }

  /**
   * Keep what the host said about models taking images, merged over what was
   * kept; with `listed` (a full listing's model ids), a model no longer there
   * is dropped, so a model removed from Ollama is not offered to describe.
   * Only onto the account version it was learned for. Failures are silent:
   * the provider's row answers meanwhile.
   */
  async #rememberVision(id: string, revision: number, learned: Record<string, ModelVision>, listed?: ReadonlySet<string>): Promise<void> {
    if (Object.keys(learned).length === 0 && !listed) return;
    const live = this.#rows.get(id);
    const before = live?.modelVision ?? {};
    const merged: Record<string, ModelVision> = {};
    for (const model of Object.keys(before)) {
      const kept = modelVisionOf(before, model);
      if (kept && (!listed || listed.has(model))) merged[model] = kept;
    }
    for (const [model, value] of Object.entries(learned)) {
      delete merged[model];
      merged[model] = value;
    }
    const entries = Object.entries(merged);
    const capped = Object.fromEntries(entries.slice(Math.max(0, entries.length - REPORTED_WINDOWS_MAX)));
    if (JSON.stringify(capped) === JSON.stringify(before)) return;
    const { rows } = await this.deps.pool.query(
      `update core.provider_accounts set model_vision=$2::jsonb where id=$1 and revision=$3 and not deleting returning model_vision as "modelVision"`,
      [id, JSON.stringify(capped), revision]);
    const current = this.#rows.get(id);
    if (rows[0] && current && current.revision === revision) this.#rows.set(id, { ...current, modelVision: rows[0].modelVision });
  }

  /**
   * A model turned an image down in a run: for `REFUSAL_TTL_MS` (or until the
   * owner saves or tests the account) it is sent none, whatever the host says.
   */
  async #rememberRefusal(id: string, revision: number, model: string): Promise<void> {
    const { rows } = await this.deps.pool.query(
      `update core.provider_accounts set model_refusals = model_refusals || jsonb_build_object($2::text, $3::text)
        where id=$1 and revision=$4 and not deleting returning model_refusals as "modelRefusals"`,
      [id, model, new Date().toISOString(), revision]);
    const current = this.#rows.get(id);
    if (rows[0] && current && current.revision === revision) this.#rows.set(id, { ...current, modelRefusals: rows[0].modelRefusals });
  }

  /** The owner saved or tested the account: a refusal learned before is tried again. */
  async #forgetRefusals(id: string): Promise<void> {
    await this.deps.pool.query(`update core.provider_accounts set model_refusals='{}'::jsonb where id=$1 and model_refusals <> '{}'::jsonb`, [id]);
    const current = this.#rows.get(id);
    if (current) this.#rows.set(id, { ...current, modelRefusals: {} });
  }

  /**
   * The models that can describe an image on this machine: every model the
   * host said `sees` (not `remote`: a cloud model the local Ollama forwards
   * to ollama.com, nor any id ending `-cloud`/`:cloud`), on an enabled
   * account whose address is loopback and that holds no device key (Ollama
   * Cloud tags `vision` too, and its ids carry no ":cloud"). An image sent to
   * one never leaves the machine. The account's own default model first.
   */
  localVisionModels(): LocalVisionModel[] {
    const out: LocalVisionModel[] = [];
    for (const row of this.#rows.values()) {
      if (!row.enabled || row.deleting || row.auth === 'device-key' || !isLocalAccount(row)) continue;
      const models = Object.keys(row.modelVision ?? {}).filter((model) => modelVisionOf(row.modelVision, model) === 'sees' && !isCloudModelId(model));
      models.sort((a, b) => Number(b === row.defaultModel) - Number(a === row.defaultModel));
      for (const model of models) out.push({ accountId: row.id, label: row.label, baseUrl: row.baseUrl, model, isDefault: model === row.defaultModel });
    }
    return out;
  }

  /** Whether a model of this account takes images, as last learned; undefined when nothing was. */
  modelVision(id: string, model: string): ModelVision | undefined {
    return modelVisionOf(this.#rows.get(id)?.modelVision, model);
  }

  /**
   * List the models a credential can reach, before anything is saved.
   *
   * Nothing is written: the secret is used for one request and dropped. This is
   * what lets the add-account form offer a real list to pick from rather than
   * asking the owner to type a model id from memory. Subscription accounts
   * cannot be probed; they connect first.
   */
  async probeModels(body: unknown): Promise<AccountModels> {
    const parsed = probeSchema.safeParse(body);
    if (!parsed.success) throw new ProviderAccountError(400, 'Invalid probe.');
    const input = parsed.data;
    if (input.auth === 'none' && input.kind !== 'openai-compatible') throw new ProviderAccountError(400, 'This provider requires an API key.');
    if (input.auth === 'api-key' && !input.secret) throw new ProviderAccountError(400, 'Enter the API key first.');
    const placeholder = input.kind === 'anthropic' ? 'claude-sonnet-5' : input.kind === 'openai' ? 'gpt-5' : 'probe';
    const row: ProviderAccount = { id: 'probe', label: 'probe', kind: input.kind, auth: input.auth, baseUrl: input.baseUrl ?? '', defaultModel: placeholder, enabled: true, revision: 0 };
    try {
      return await (this.deps.listModels ?? listProviderModels)(resolveProviderAccount(row, placeholder, input.secret ?? null));
    } catch (error) {
      const diagnostic = providerDiagnostic(error, diagnosticContext(row));
      throw new ProviderAccountError(502, `Could not load models. ${diagnostic.message} You can still enter a custom model.`);
    }
  }

  save(body: unknown) { return this.#serial(async () => {
    const parsed = saveSchema.safeParse(body);
    if (!parsed.success) throw new ProviderAccountError(400, 'Invalid account settings.');
    const input = parsed.data;
    if ((input.kind === 'codex') !== (input.auth === 'chatgpt')) throw new ProviderAccountError(400, 'Codex accounts require ChatGPT subscription sign-in.');
    if (input.kind === 'codex' && !this.codex) throw new ProviderAccountError(400, SIGNIN_HIDDEN.codex);
    if (input.kind === 'codex' && input.secret) throw new ProviderAccountError(400, 'ChatGPT accounts use device sign-in, not a pasted token.');
    if (input.auth === 'anthropic-oauth' && (input.kind !== 'anthropic' || input.secret)) throw new ProviderAccountError(400, 'Claude OAuth requires an Anthropic account and browser sign-in, not a pasted token.');
    if (input.auth === 'device-key') {
      if (input.kind !== 'openai-compatible' || input.secret) throw new ProviderAccountError(400, 'An Ollama device key is made by buddi and connected on ollama.com, not pasted.');
      if (input.baseUrl && input.baseUrl.replace(/\/+$/, '') !== OLLAMA_CLOUD_ACCOUNT_URL) throw new ProviderAccountError(400, 'A device key only connects to Ollama Cloud. Use a key for another address.');
      if (!this.ollama) throw new ProviderAccountError(409, 'Configure a credential vault on the host first.');
    }
    const old = input.id ? await this.#row(input.id) : undefined;
    if (input.auth === 'anthropic-oauth' && !old && !this.anthropicOAuthEnabled) throw new ProviderAccountError(400, SIGNIN_HIDDEN.claude);
    if (old?.deleting) throw new ProviderAccountError(409, 'Removal is pending. Unlock the vault and finish removing this account.');
    if (old && input.revision !== old.revision) throw new ProviderAccountError(409, 'This account changed. Reload before saving.');
    if (old && (old.kind !== input.kind || old.auth !== input.auth)) throw new ProviderAccountError(400, 'Create a separate account to change provider or authentication type.');
    if (input.auth === 'none' && (input.kind !== 'openai-compatible' || input.secret)) throw new ProviderAccountError(400, 'No-key authentication is only available for compatible endpoints.');
    if (input.secret && /[\r\n\x00-\x1f]/.test(input.secret)) throw new ProviderAccountError(400, 'Credential cannot contain control characters.');
    let baseUrl: string;
    try { baseUrl = accountBaseUrl(input.kind, input.auth === 'device-key' ? OLLAMA_CLOUD_ACCOUNT_URL : input.baseUrl); }
    catch (e) { throw new ProviderAccountError(400, (e as Error).message); }
    // Never send an existing key to a newly edited destination without the
    // owner explicitly supplying a credential for that destination.
    if (old && old.baseUrl !== baseUrl && input.auth !== 'none' && !input.secret) throw new ProviderAccountError(400, 'Enter the credential again when changing the endpoint.');
    const modelError = accountModelProblem(input.kind, input.defaultModel);
    if (modelError) throw new ProviderAccountError(400, modelError);
    const id = old?.id ?? randomUUID();
    if (old?.kind === 'codex') await this.#cancelCodex(id);
    const lease = old?.kind === 'codex' ? await this.#codexAccess(old, false) : undefined;
    const oauthLease = old?.auth === 'anthropic-oauth' ? await this.#anthropicAccess(old, false) : undefined;
    try {
    if (old?.auth === 'anthropic-oauth') this.anthropic?.forget(id);
    let secretRef = old?.secretRef ?? (input.auth === 'anthropic-oauth' ? `ANTHROPIC_ACCOUNT_${randomUUID().replaceAll('-', '_')}` : input.kind === 'codex' ? `CODEX_ACCOUNT_${randomUUID().replaceAll('-', '_')}`
      : input.auth === 'device-key' ? `OLLAMA_DEVICE_${randomUUID().replaceAll('-', '_')}` : null);
    if (input.secret) {
      if (!this.vault) throw new ProviderAccountError(409, 'Configure a credential vault on the host first.');
      // The credential is an owner secret bound to this account row
      // (owner-secrets §7), pre-approved because the owner typed it here.
      secretRef = `PROVIDER_ACCOUNT_${randomUUID().replaceAll('-', '_')}`;
      try {
        await putOwnerSecret(this.deps.pool as Pool, this.vault, {
          name: secretRef, value: input.secret,
          bindings: [{ kind: ACCOUNTS_PROVIDER_KIND, target: id, rule: 'pre-approved' }],
        });
      } catch { throw new ProviderAccountError(409, 'Could not save the credential to the vault.'); }
    }
    try {
      if (old) {
        const result = await this.deps.pool.query(`update core.provider_accounts set label=$2,base_url=$3,default_model=$4,
          enabled=$5,secret_ref=$6,legacy_env=$7,context_window_tokens=$9,revision=revision+1,updated_at=now() where id=$1 and revision=$8 returning id`,
        [id,input.label,baseUrl,input.defaultModel,input.enabled,secretRef,input.secret ? null : old.legacyEnv,old.revision,
          input.contextWindowTokens ?? null]);
        if (!result.rows.length) throw new ProviderAccountError(409, 'This account changed. Reload before saving.');
      } else await this.deps.pool.query(`insert into core.provider_accounts (id,label,kind,auth,base_url,default_model,enabled,secret_ref,context_window_tokens)
        values ($1,$2,$3,$4,$5,$6,$7,$8,$9)`, [id,input.label,input.kind,input.auth,baseUrl,input.defaultModel,input.enabled,secretRef,
          input.contextWindowTokens ?? null]);
    } catch (error) {
      // Only delete the new, unreferenced secret; never alter the previous one.
      if (input.secret && secretRef) await deleteAccountSecret(this.deps.pool as Pool, this.vault, secretRef);
      throw error;
    }
    let warning: string | undefined;
    if (input.secret && old?.secretRef && !old.legacyEnv) {
      try { await deleteAccountSecret(this.deps.pool as Pool, this.vault, old.secretRef); }
      catch { warning = 'Account saved. Its retired credential could not be removed from the vault.'; }
    }
    this.#tests.delete(id);
    this.#modelLists.delete(id);
    // An edited account (a new key, a paid plan) starts with a clean slate.
    if (old) await clearLimit(this.deps.pool, id).catch(() => {});
    if (old) await this.deps.pool.query(`update core.provider_accounts set model_refusals='{}'::jsonb where id=$1`, [id]).catch(() => {});
    await this.load();
    // A new account, key or address is another endpoint.
    if (!old || input.secret || old.baseUrl !== baseUrl) await this.#endpointChanged(id);
    return { id, warning };
    } finally { await lease?.release(); await oauthLease?.release(); }
  }); }

  assign(agentId: string, body: unknown) { return this.#serial(async () => {
    const agent = this.deps.catalog().get(agentId);
    if (!agent) throw new ProviderAccountError(404, 'Agent not found.');
    const parsed = z.object({ accountId: z.string().min(1), model: z.string().trim().min(1).max(150) }).strict().safeParse(body);
    if (!parsed.success) throw new ProviderAccountError(400, 'Choose an account and model.');
    const row = await this.#row(parsed.data.accountId);
    const issue = accountModelProblem(row.kind, parsed.data.model);
    if (issue) throw new ProviderAccountError(400, issue);
    if (!row.enabled) throw new ProviderAccountError(409, 'Enable this account before assigning it.');
    const result = await this.deps.pool.query(`with selected as (
      select id from core.provider_accounts where id=$2 and enabled=true and deleting=false for update
    ) insert into core.agent_provider_accounts (agent_id,account_id,model) select $1,id,$3 from selected
      on conflict (agent_id) do update set account_id=$2, model=$3,updated_at=now() returning agent_id`, [agentId,row.id,parsed.data.model]);
    if (!result.rows.length) throw new ProviderAccountError(409, 'Account was disabled or removed. Reload before assigning it.');
    await this.load();
    return { changed: ['account', 'model'], note: 'Applies to new runs on every surface; active runs keep their selected account' };
  }); }

  remove(id: string, revision: number) { return this.#serial(async () => {
    const row = await this.#row(id);
    if (row.revision !== revision) throw new ProviderAccountError(409, 'This account changed. Reload before removing it.');
    const assigned = await this.deps.pool.query<{ agent_id: string }>('select agent_id from core.agent_provider_accounts where account_id=$1', [id]);
    // An assignment whose agent was deleted is not a use: it only lingered
    // because deleting an agent never cleared its row. Those go now; an agent
    // that still exists keeps the account in use.
    const live = assigned.rows.filter((r) => this.#agentExists(r.agent_id));
    if (live.length) throw new ProviderAccountError(409, 'Reassign the agents using this account before removing it. You can disable it instead.');
    if (assigned.rows.length) {
      await this.deps.pool.query('delete from core.agent_provider_accounts where account_id=$1 and agent_id = any($2)', [id, assigned.rows.map((r) => r.agent_id)]);
      for (const r of assigned.rows) this.#bindings.delete(r.agent_id);
    }
    if (row.kind === 'codex') await this.#cancelCodex(id);
    const lease = row.kind === 'codex' ? await this.#codexAccess(row, false) : undefined;
    const oauthLease = row.auth === 'anthropic-oauth' ? await this.#anthropicAccess(row, false) : undefined;
    try {
    this.anthropic?.forget(id);
    this.ollama?.forget(id);
    // A tombstone prevents reactivation even if vault deletion is denied.
    const disabled = await this.deps.pool.query(`update core.provider_accounts set enabled=false,deleting=true,revision=revision+1
      where id=$1 and revision=$2 returning id`, [id,revision]);
    if (!disabled.rows.length) throw new ProviderAccountError(409, 'This account changed. Reload before removing it.');
    await this.load();
    try { await deleteAccountSecret(this.deps.pool as Pool, this.vault, row.secretRef ?? undefined); }
    catch { throw new ProviderAccountError(409, 'Account disabled, but its credential could not be removed. Unlock the vault and retry removal.'); }
    await this.deps.pool.query('delete from core.provider_accounts where id=$1 and deleting=true and revision=$2', [id,revision+1]);
    this.#tests.delete(id); await this.load();
    this.codex?.forget(id);
    return { removed: true };
    } finally { await lease?.release(); await oauthLease?.release(); }
  }); }

  /** The limit standing on an account now, or null once it has lapsed. */
  rateLimit(id: string): AccountRateLimit | null {
    const limit = this.#limits.get(id);
    return limit && Date.parse(limit.until) > Date.now() ? limit : null;
  }

  /**
   * Keep what a call taught about the account's limit: a refusal that named a
   * time sets it, a success lifts it. Never fails the call it follows.
   */
  async #noteLimit(id: string, error: unknown | null): Promise<void> {
    try {
      if (error === null) {
        if (!this.#limits.has(id)) return;
        this.#limits.delete(id);
        await clearLimit(this.deps.pool, id);
        return;
      }
      const limit = limitFromError(error);
      if (!limit) return;
      this.#limits.set(id, limit);
      await recordLimit(this.deps.pool, id, limit);
    } catch { /* the limit is advice; the call's own outcome stands */ }
  }

  /** Pins account identity/model for a run; disabling stops its next model call. */
  provider(ref: ProviderRef): RuntimeProvider {
    const id = ref.accountId;
    if (!id) throw new ProviderAccountError(409, 'Choose a provider account for this agent in Settings → Agents.');
    const snapshot = this.#rows.get(id);
    if (!snapshot) throw new ProviderAccountError(409, 'Provider account is no longer available.');
    // A ChatGPT account speaks the Responses API, whose row matches OpenAI's:
    // parallel tool calls, usage reported, no native search, no documents.
    const row = providerCapabilities(accountProtocol(snapshot.kind));
    // What this model was learned to do overrides the row: a model the host
    // says is blind, or that turned an image down lately, is sent none.
    const blind = modelVisionOf(snapshot.modelVision, ref.model) === 'blind' || refusedRecently(snapshot.modelRefusals, ref.model);
    // Never the other way: the row is what the wire can carry.
    const capabilities = blind ? { ...row, multimodalImage: false } : row;
    return {
      capabilities,
      complete: async request => {
        const row = await this.#row(id);
        if (row.revision !== snapshot.revision) throw new ProviderAccountError(409, 'Provider account settings changed during this run. Send a new message to continue with the updated account.');
        // A spent daily quota does not come back for asking: refuse here,
        // with the same error the provider gave, until it resets.
        const standing = await limitOn(this.deps.pool, id).catch(() => null);
        if (standing?.scope === 'day') throw dailyLimitError(standing);
        try {
          let response;
          if (row.kind === 'codex') {
            if (!this.codex) throw new ProviderAccountError(409, SIGNIN_HIDDEN.codex);
            const lease = await this.#codexCompletionAccess(row, request.signal);
            try { response = await this.codex.complete(lease.access, ref.model, request); }
            finally { await lease.release(); }
          } else {
            const resolved = resolveProviderAccount(row, ref.model, await this.#usableSecret(row, request.signal));
            response = await createProvider(resolved, { onRetry: logRetry }).complete(request);
          }
          await this.#noteLimit(id, null);
          return response;
        } catch (error) {
          await this.#noteLimit(id, error);
          // Remembered, so the next run sends this model no image at all
          // instead of spending a request to learn it again.
          if (error instanceof ProviderError && error.reason === 'images-unsupported') {
            await this.#rememberRefusal(id, row.revision, ref.model).catch(() => {});
          }
          throw error;
        }
      },
    };
  }

  /**
   * Test an account. `reuseWithinMs` is the route's cooldown: a result this
   * recent, for the account as it stands, is answered again rather than
   * spending another call on the provider.
   */
  async test(id: string, options: { reuseWithinMs?: number; now?: number } = {}): Promise<TestResult> {
    if (this.#testing.has(id)) throw new ProviderAccountError(409, 'A connection test is already running for this account.');
    this.#testing.add(id);
    try {
      const row = await this.#row(id);
      const recent = this.#tests.get(id);
      if (recent && options.reuseWithinMs && this.#testedRevision.get(id) === row.revision
        && (options.now ?? Date.now()) - Date.parse(recent.checkedAt) < options.reuseWithinMs) return recent;
      if (row.kind === 'codex') throw new ProviderAccountError(400, 'A ChatGPT subscription has no output-token cap for a connection test. Connect and send a test chat instead.');
      // The owner is checking the account again: a model that turned an image down is tried again too.
      await this.#forgetRefusals(id).catch(() => {});
      let result: Omit<TestResult, 'checkedAt'>;
      let secret: string | null = null;
      const billing = testBilling(row);
      try {
        secret = await this.#usableSecret(row);
        const resolved = resolveProviderAccount(row, row.defaultModel, secret);
        const started = performance.now();
        const answer = this.deps.test ? await this.deps.test(resolved) : await createProvider(resolved, { maxTokens: 5, maxStatusRetries: 0 }).complete({
          system: 'You are checking that a connection works.', messages: [{ role: 'user', content: [{ type: 'text', text: READY_PROMPT }] }],
          // A model on this computer loads on its first request, which can take
          // a minute for a large one; a hosted provider answers in seconds or not at all.
          tools: [], signal: AbortSignal.timeout(isLocalAccount(row) ? 120_000 : 15_000),
        });
        result = readyAnswer(row.defaultModel, answer ?? undefined, Math.round(performance.now() - started), billing, secret);
      } catch (error) {
        result = { ...providerDiagnostic(error, { ...diagnosticContext(row), model: row.defaultModel }), model: row.defaultModel, detail: errorDetail(error, secret) };
        await this.#noteLimit(id, error);
      }
      if (result.state === 'connected') await this.#noteLimit(id, null);
      if ((await this.#row(id)).revision !== row.revision) throw new ProviderAccountError(409, 'Account changed during the test. Test it again.');
      const tested = { ...result, checkedAt: new Date().toISOString() };
      this.#tests.set(id, tested); this.#testedRevision.set(id, row.revision); return tested;
    } finally { this.#testing.delete(id); }
  }

  /**
   * What a plugin sees (`CoreToolContext.providerAccounts`): the listing, an HTTP
   * account resolved as a run resolves it, and a Codex account's profile
   * staged under its lock. Never the vault reference.
   */
  pluginAccess(): ProviderAccountsAccess {
    return {
      list: () => this.view().accounts.map((a) => ({
        id: a.id, label: a.label, kind: a.kind, enabled: a.enabled, configured: a.configured, defaultModel: a.defaultModel,
        ...(a.kind !== 'codex' && a.baseUrl ? { baseUrl: a.baseUrl } : {}),
        capabilities: accountCapabilities(a),
      })),
      resolve: async (id, model, signal) => {
        const row = await this.#row(id);
        if (row.deleting) throw new ProviderAccountError(409, 'This account is being removed.');
        return resolveProviderAccount(row, model, await this.#usableSecret(row, signal));
      },
      withCodexProfile: async (id, use, signal) => {
        const row = await this.#row(id);
        if (row.kind !== 'codex') throw new ProviderAccountError(400, 'This is not a Codex account.');
        if (!this.codex) throw new ProviderAccountError(409, SIGNIN_HIDDEN.codex);
        if (!row.enabled || row.deleting) throw new ProviderAccountError(409, `Provider account “${row.label}” is disabled.`);
        const lease = await this.#codexCompletionAccess(row, signal);
        try { return await this.codex.withProfile(lease.access, use); }
        finally { await lease.release(); }
      },
      generateCodexImage: async (id, options) => {
        const row = await this.#row(id);
        if (row.kind !== 'codex') throw new ProviderAccountError(400, 'This is not a Codex account.');
        if (!this.codex) throw new ProviderAccountError(409, SIGNIN_HIDDEN.codex);
        if (!row.enabled || row.deleting) throw new ProviderAccountError(409, `Provider account “${row.label}” is disabled.`);
        const model = options.model?.trim() || row.defaultModel;
        if (model.length > 150 || /[\x00-\x20\x7f]/.test(model)) throw new ProviderAccountError(400, 'Enter a valid model id.');
        const lease = await this.#codexCompletionAccess(row, options.signal);
        try { return await this.codex.generateImage(lease.access, model, options); }
        finally { await lease.release(); }
      },
    };
  }

  async #cancelCodex(id: string) {
    await this.codex?.cancel(id);
    await this.#codexReleased.get(id);
  }

  async #usableSecret(row: Row, signal?: AbortSignal): Promise<string | null> {
    if (row.auth === 'device-key') {
      if (!this.ollama || !row.secretRef) throw new ProviderAccountError(409, 'Configure a credential vault on the host first.');
      try { return await this.ollama.credential(row.secretRef); }
      catch (error) {
        // Never propagate vault errors, which may carry key material.
        throw new ProviderAccountError(409, error instanceof Error && /^(Connect this Ollama|Invalid Ollama device key|The credential vault)/.test(error.message)
          ? error.message : 'Could not read the Ollama device key. Check the vault and connect again.');
      }
    }
    if (row.auth !== 'anthropic-oauth') {
      if (row.auth === 'none' || row.secretRef === null) return this.#secret(row);
      // A legacy account names buddi's own key (`OPENAI_API_KEY`), which is
      // not an owner secret and never will be until the owner replaces it. Asking owner secrets for it would only write a
      // refusal to the use log on every reload; the raw vault answers directly.
      if (row.legacyEnv !== null) return this.#secret(row);
      /*
       * The run path reads the credential through the owner secrets area
       * (owner-secrets §7): the binding found and the rule applied, the use
       * recorded — `pre-approved` delivers, so no card stands between an
       * agent and its model call. A legacy account's named environment
       * variable is buddi's own key and answers from the raw vault as before.
       */
      let value: string | null | undefined;
      const result = await useOwnerSecret(
        {
          pool: this.deps.pool as Pool,
          vault: this.vault,
          plugin: 'accounts',
          buddi: { version: '0.0', plugin: 'accounts' } as unknown as BuddiHost,
          now: () => new Date(),
          deliverInto: (delivered) => {
            value = delivered;
          },
        },
        { name: row.secretRef, kind: ACCOUNTS_PROVIDER_KIND, target: row.id },
      );
      if ('done' in result) return value ?? null;
      if ('pending' in result) throw new ProviderAccountError(409, `The owner has not approved this account's credential yet (action ${result.pending}).`);
      if (/not bound|no secret named|no vault/.test(result.refused)) {
        // Not an owner secret (a legacy entry the adoption has not reached, or
        // a fresh row): the raw vault answers as it always has.
        return this.#secret(row);
      }
      throw new ProviderAccountError(409, result.refused);
    }
    if (!this.anthropicOAuthEnabled) throw new ProviderAccountError(409, SIGNIN_HIDDEN.claude);
    const lease = await this.#anthropicAccess(row, true, signal);
    try { return await this.anthropic!.credential(row.secretRef!); }
    catch (error) {
      // Never propagate vault or transport errors, which may contain secrets.
      throw new ProviderAccountError(409, error instanceof Error && /^(Connect this Claude|Claude token refresh|Invalid Claude credential|Claude credentials rotated|Claude authorization)/.test(error.message)
        ? error.message : 'Could not access Claude credentials securely. Check the vault and reconnect this account.');
    } finally { await lease.release(); }
  }

  async #anthropicAccess(row: Row, requireEnabled = true, signal?: AbortSignal) {
    if (row.auth !== 'anthropic-oauth' || !row.secretRef || !this.anthropic) throw new ProviderAccountError(409, 'Claude OAuth account is unavailable.');
    const deadline = Date.now() + 25_000;
    while (true) {
      signal?.throwIfAborted();
      const client = await this.deps.pool.connect();
      let acquired = false;
      try {
        acquired = (await client.query("select pg_try_advisory_lock(hashtext('buddi-anthropic-oauth'),hashtext($1)) as acquired", [row.id])).rows[0]?.acquired === true;
        if (acquired) {
          const current = (await client.query(`select ${columns} from core.provider_accounts where id=$1`, [row.id])).rows[0] as Row | undefined;
          if (!current || current.revision !== row.revision || (requireEnabled && (!current.enabled || current.deleting))) throw new ProviderAccountError(409, 'Claude account changed or is disabled. Refresh and try again.');
          return { release: async () => {
            try { await client.query("select pg_advisory_unlock(hashtext('buddi-anthropic-oauth'),hashtext($1))", [row.id]); }
            finally { client.release(); }
          } };
        }
      } catch (error) {
        if (acquired) await client.query("select pg_advisory_unlock(hashtext('buddi-anthropic-oauth'),hashtext($1))", [row.id]).catch(() => {});
        client.release(); throw error;
      }
      client.release();
      if (Date.now() >= deadline) throw new ProviderAccountError(423, 'Claude account is busy. Try again shortly.');
      await delay(100, undefined, { signal });
    }
  }

  anthropicAction(id: string, action: 'login' | 'complete-login' | 'cancel-login' | 'logout', body: { revision?: unknown; attemptId?: unknown; code?: unknown }, owner: string) {
    return this.#serial(async () => {
      const row = await this.#row(id);
      if (!owner || row.auth !== 'anthropic-oauth' || row.revision !== body.revision) throw new ProviderAccountError(409, 'Account changed. Refresh before continuing.');
      if ((action === 'login' || action === 'complete-login') && !this.anthropicOAuthEnabled) throw new ProviderAccountError(409, SIGNIN_HIDDEN.claude);
      const lease = await this.#anthropicAccess(row, action === 'login' || action === 'complete-login');
      try {
        if (action === 'complete-login') {
          if (typeof body.attemptId !== 'string' || typeof body.code !== 'string' || body.code.length > 8192) throw new ProviderAccountError(400, 'Paste the full authorization code.');
          try { await this.anthropic!.finish(id, row.revision, owner, body.attemptId, body.code, row.secretRef!); }
          catch (error) { throw new ProviderAccountError(409, (error as Error).message); }
        } else {
          this.anthropic!.forget(id);
          if (action === 'logout') {
            try { await deleteAccountSecret(this.deps.pool as Pool, this.vault!, row.secretRef!); }
            catch { throw new ProviderAccountError(409, 'Could not remove Claude credentials. Unlock the vault and retry.'); }
          }
        }
        // Invalidates pending attempts in other processes, and old run snapshots.
        await this.deps.pool.query('update core.provider_accounts set revision=revision+1,updated_at=now() where id=$1', [id]);
        this.#modelLists.delete(id); this.#tests.delete(id);
        await this.load();
        if (action === 'complete-login' || action === 'logout') await this.#endpointChanged(id);
        return action === 'login' ? this.anthropic!.start(id, row.revision + 1, owner) : { completed: true };
      } finally { await lease.release(); }
    });
  }

  /**
   * Ollama Cloud with a device key: `connect` makes a key pair in the vault and
   * answers with the page to press Connect on; `poll` asks ollama.com once
   * whether that happened; `disconnect` removes the key from the vault. The
   * device stays listed on ollama.com until the owner removes it there.
   */
  ollamaAction(id: string, action: 'connect' | 'poll' | 'disconnect', body: { revision?: unknown; attemptId?: unknown }, owner: string) {
    return this.#serial(async () => {
      const row = await this.#row(id);
      if (!owner || row.auth !== 'device-key' || !row.secretRef) throw new ProviderAccountError(409, 'This is not an Ollama Cloud account connected with a device key.');
      if (!this.ollama) throw new ProviderAccountError(409, 'Configure a credential vault on the host first.');
      if (row.deleting) throw new ProviderAccountError(409, 'Removal is pending. Unlock the vault and finish removing this account.');
      if (action === 'poll') {
        if (typeof body.attemptId !== 'string') throw new ProviderAccountError(400, 'Connect first.');
        let answer;
        try { answer = await this.ollama.poll(id, row.revision, owner, body.attemptId, row.secretRef); }
        catch (error) { throw new ProviderAccountError(409, (error as Error).message); }
        if (answer.state === 'connected') { this.#tests.delete(id); await this.load(); await this.#endpointChanged(id); }
        return answer;
      }
      if (row.revision !== body.revision) throw new ProviderAccountError(409, 'Account changed. Refresh before continuing.');
      if (action === 'connect' && !row.enabled) throw new ProviderAccountError(409, 'Enable this account before connecting it.');
      this.ollama.forget(id);
      let unpaired = false;
      if (action === 'disconnect') {
        unpaired = await this.ollama.unpair(row.secretRef);
        try { await deleteAccountSecret(this.deps.pool as Pool, this.vault!, row.secretRef); }
        catch { throw new ProviderAccountError(409, 'Could not remove the Ollama device key. Unlock the vault and retry.'); }
      }
      // A new key, or none: runs that started on the old one stop at their next call.
      await this.deps.pool.query('update core.provider_accounts set revision=revision+1,updated_at=now() where id=$1', [id]);
      this.#modelLists.delete(id); this.#tests.delete(id);
      if (action === 'disconnect') {
        await this.load();
        await this.#endpointChanged(id);
        return { removed: true, unpaired, note: unpaired
          ? 'Disconnected. The key is gone from buddi, and ollama.com no longer lists this device.'
          : 'Disconnected. The key is gone from buddi. ollama.com did not confirm it forgot this device; if it is still listed in your ollama.com settings, remove it there.' };
      }
      let started;
      try { started = await this.ollama.start(id, row.revision + 1, owner, row.secretRef); }
      catch (error) { await this.load(); await this.#endpointChanged(id); throw new ProviderAccountError(409, (error as Error).message); }
      await this.load();
      await this.#endpointChanged(id);
      return started;
    });
  }

  async #codexCompletionAccess(row: Row, signal?: AbortSignal) {
    const deadline = Date.now() + 120_000;
    while (true) {
      signal?.throwIfAborted();
      try { return await this.#codexAccess(row); }
      catch (error) {
        if (!(error instanceof ProviderAccountError) || error.status !== 423 || Date.now() >= deadline) throw error;
        // Release the DB client between attempts: queued agents cannot exhaust
        // the pool and starve the run that needs to finish refreshing its token.
        await delay(250, undefined, { signal });
      }
    }
  }

  async #codexAccess(row: Row, requireEnabled = true) {
    if (!this.codex || !row.secretRef || row.kind !== 'codex') throw new ProviderAccountError(409, 'Codex account is unavailable.');
    const client = await this.deps.pool.connect();
    let acquired = false;
    let released = () => {};
    try {
      const result = await client.query("select pg_try_advisory_lock(hashtext('buddi-codex'),hashtext($1)) as acquired", [row.id]);
      acquired = result.rows[0]?.acquired === true;
      if (!acquired) throw new ProviderAccountError(423, 'This Codex account is busy in another run. Try again when it finishes.');
      this.#codexReleased.set(row.id, new Promise<void>((resolve) => { released = resolve; }));
      const access: CodexAccountAccess = { id: row.id, secretRef: row.secretRef, check: async () => {
        const current = (await client.query(`select ${columns} from core.provider_accounts where id=$1`, [row.id])).rows[0] as Row | undefined;
        if (!current) throw new ProviderAccountError(409, 'Codex account was removed.');
        if ((requireEnabled && (!current.enabled || current.deleting)) || current.revision !== row.revision) throw new ProviderAccountError(409, 'Codex account was disabled or changed. Start a new run.');
      } };
      await access.check();
      return { access, release: async () => {
        try { await client.query("select pg_advisory_unlock(hashtext('buddi-codex'),hashtext($1))", [row.id]); }
        finally { client.release(); this.#codexReleased.delete(row.id); released(); }
      } };
    } catch (error) {
      if (acquired) await client.query("select pg_advisory_unlock(hashtext('buddi-codex'),hashtext($1))", [row.id]);
      client.release(); if (acquired) { this.#codexReleased.delete(row.id); released(); } throw error;
    }
  }

  codexAction(id: string, action: 'login' | 'cancel-login' | 'logout', revision: unknown) { return this.#serial(async () => {
    const row = await this.#row(id);
    if (!this.codex || row.kind !== 'codex' || !row.secretRef) throw new ProviderAccountError(409, 'Codex account is unavailable.');
    if (revision !== row.revision) throw new ProviderAccountError(409, 'Account changed. Refresh before continuing.');
    if (action === 'cancel-login') { await this.#cancelCodex(id); return { cancelled: true }; }
    if (action === 'logout') {
      await this.#cancelCodex(id);
      const lease = await this.#codexAccess(row, false);
      try { await deleteAccountSecret(this.deps.pool as Pool, this.vault!, row.secretRef); }
      finally { await lease.release(); }
      this.codex.forget(id);
      // Runs on the old sign-in stop at their next call, and listings in flight write nothing.
      await this.deps.pool.query('update core.provider_accounts set revision=revision+1,updated_at=now() where id=$1', [id]);
      await this.load();
      await this.#endpointChanged(id);
      return { removed: true };
    }
    const lease = await this.#codexAccess(row);
    try {
      const started = await this.codex.login(lease.access);
      void started.finished.then(() => lease.release()).then(() => {
        if (this.codex?.view(id)?.state !== 'connected') return;
        // Another ChatGPT sign-in may be another plan: a new account version,
        // as a Claude sign-in is, then its own windows.
        return this.#serial(async () => {
          await this.deps.pool.query('update core.provider_accounts set revision=revision+1,updated_at=now() where id=$1', [id]);
          await this.load();
          await this.#endpointChanged(id);
        });
      }).catch(() => {});
      return started.view;
    } catch {
      await lease.release();
      const view = this.codex.view(id);
      throw new ProviderAccountError(409, view?.state === 'failed' && view.message ? view.message : 'Could not start ChatGPT sign-in. Check the host vault and try again.');
    }
  }); }
}

/** An account on this computer: a loopback address, where the first request may be a model load. */
/** Every attempt that failed and is about to be retried, on the process log, as the bootstrap's own adapters do. */
function logRetry(notice: { attempt: number; delayMs: number; kind: string; detail: string }): void {
  console.error(`provider: ${notice.kind} attempt ${notice.attempt} failed, retrying in ${notice.delayMs}ms — ${notice.detail}`);
}

/** Who pays for a test call, when buddi knows: a key bills itself, a sign-in uses the plan. */
function testBilling(row: Pick<ProviderAccount, 'kind' | 'auth' | 'baseUrl'>): 'key' | 'plan' | null {
  if (row.auth === 'anthropic-oauth' || row.auth === 'device-key' || row.auth === 'chatgpt') return 'plan';
  if (row.auth === 'api-key' && !isLocalAccount(row)) return 'key';
  return null;
}

/** "1.4 s": one decimal under ten seconds, whole seconds after. */
function seconds(ms: number): string {
  const s = ms / 1000;
  return s < 10 ? `${s.toFixed(1)} s` : `${Math.round(s)} s`;
}

/**
 * The sentence for a test that got an answer: what was asked, what came back,
 * how long it took and roughly what it cost. A reasoning model may spend its
 * five tokens thinking and say nothing; the account still works.
 */
export function readyAnswer(model: string, answer: CompletionResponse | undefined, elapsedMs: number, billing: 'key' | 'plan' | null, secret: string | null = null): Omit<TestResult, 'checkedAt'> {
  // Scrubbed whole, before it is cut: a credential echoed across the cut would
  // otherwise leave its first characters on the screen.
  const raw = (answer?.content ?? []).map((b) => (b.type === 'text' ? b.text : '')).join('');
  const text = scrubbed(raw, secret).replace(/\s+/g, ' ').trim().slice(0, 40);
  const u = answer?.usage;
  const tokens = u ? u.input + u.output + (u.cacheRead ?? 0) + (u.cacheWrite ?? 0) : undefined;
  const said = text ? `it said ‘${text}’ in ${seconds(elapsedMs)}` : `it answered in ${seconds(elapsedMs)}, with no words inside the five-token limit`;
  const cost = tokens ? ` · about ${tokens} tokens` : '';
  const who = billing === 'key' ? ', billed to this key' : billing === 'plan' ? ', on your plan' : '';
  return {
    state: 'connected', message: `Asked ${model} to say ready → ${said}${cost}${tokens ? who : ''}.`,
    httpStatus: null, retryAt: null, model, reply: text, elapsedMs, ...(tokens !== undefined ? { tokens } : {}), billing,
  };
}

/** The provider's own words for Details: the key and every stored secret scrubbed out, kept short. */
function errorDetail(error: unknown, secret: string | null): string | null {
  const raw = error instanceof Error ? error.message : typeof error === 'string' ? error : '';
  if (!raw) return null;
  const text = scrubbed(raw, secret).replace(/\s+/g, ' ').trim();
  return text.length > 300 ? `${text.slice(0, 299)}…` : text;
}

/** A provider's text with the account's credential, every stored secret and anything key-shaped taken out. */
function scrubbed(raw: string, secret: string | null): string {
  const text = secret ? scrubValueFrom(secret, 'key', raw).text : raw;
  return scrubText(text).replace(/\b(sk|sk-ant|AIza|ghp|xox[abp])[-_A-Za-z0-9]{12,}/g, '‹key›');
}

function isLocalAccount(row: { kind: string; baseUrl?: string | null }): boolean {
  if (row.kind !== 'openai-compatible' || !row.baseUrl) return false;
  try {
    const host = new URL(row.baseUrl).hostname;
    return host === '127.0.0.1' || host === 'localhost' || host === '::1' || host === '[::1]';
  } catch {
    return false;
  }
}
