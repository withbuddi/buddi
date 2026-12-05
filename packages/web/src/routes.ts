/**
 * Where the dashboard's routes live.
 *
 * Five places, in the order the rail reads them: Home, Chat, Agents, Activity,
 * Settings. Everything the old monitoring pages listed is reachable from one of
 * those, and the old hashes still resolve — a bookmark or a phone's back button
 * lands where it always did, just on the page that now owns that content.
 */
export const HOME_ROUTE = '#/';
/** Home, scrolled to "Needs you": where the footer's approvals go. */
export const NEEDS_ROUTE = '#/needs';
export const CHAT_ROUTE = '#/chat';
export const AGENTS_ROUTE = '#/agents';
export const ACTIVITY_ROUTE = '#/activity';
export const SETTINGS_ROUTE = '#/settings';
export const FILES_ROUTE = '#/files';
/**
 * First run. Not a place on the rail: the wizard takes the whole window, and
 * the shell is what it hands the owner at the end.
 */
export const WELCOME_ROUTE = '#/welcome';

/** `#/welcome?step=model` — a deep link into one screen of the wizard. */
export function welcomeRoute(step?: string | null): string {
  return step ? `${WELCOME_ROUTE}?step=${encodeURIComponent(step)}` : WELCOME_ROUTE;
}

/** The step a welcome hash names, or null when the hash is not the wizard's. */
export function parseWelcomeRoute(hash: string): { step: string | null } | null {
  const match = /^#\/welcome(?:\?(.*))?$/.exec(hash);
  if (!match) return null;
  try {
    return { step: new URLSearchParams(match[1] ?? '').get('step') };
  } catch {
    return { step: null };
  }
}

/** One file in the library, by id. Authenticated dashboard links, never sharing links. */
export interface FileFilters { q?: string; origin?: string; family?: string }
/**
 * A file's page: `#/files/<fileId>`, the same address across its versions
 * (a Restore keeps it); `?v=<n>` shows an older version. A version's id in
 * place of the file's still opens its file (the page replaces the address).
 */
export function fileRoute(fileId?: string | null, filters: FileFilters = {}, version?: number): string {
  const params = new URLSearchParams();
  if (filters.q) params.set('q', filters.q);
  if (filters.origin) params.set('origin', filters.origin);
  if (filters.family) params.set('family', filters.family);
  if (fileId && version !== undefined) params.set('v', String(version));
  const query = params.toString();
  return `${FILES_ROUTE}${fileId ? `/${encodeURIComponent(fileId)}` : ''}${query ? `?${query}` : ''}`;
}
export function parseFileRoute(hash: string): { fileId?: string; version?: number; filters: FileFilters } | null {
  const match = /^#\/files(?:\/([^/?]+))?(?:\?(.*))?$/.exec(hash);
  if (!match) return null;
  try {
    const params = new URLSearchParams(match[2] ?? '');
    const filters: FileFilters = {};
    if (params.get('q')) filters.q = params.get('q')!;
    if (params.get('origin')) filters.origin = params.get('origin')!;
    if (params.get('family')) filters.family = params.get('family')!;
    const v = Number(params.get('v'));
    return { ...(match[1] ? { fileId: decodeURIComponent(match[1]) } : {}), ...(match[1] && Number.isInteger(v) && v > 0 ? { version: v } : {}), filters };
  } catch { return null; }
}

/** Stable owner-only links; the server's normal dashboard authentication applies. */
export function chatRoute(agentId: string, conversationId?: string | null, tab?: 'browser'): string {
  return `#/chat/${encodeURIComponent(agentId)}${conversationId ? `/${encodeURIComponent(conversationId)}` : ''}${tab ? `?tab=${tab}` : ''}`;
}

/**
 * `?tab=browser` is a landing instruction, not a piece of state: it says which
 * panel of the conversation the owner meant when they followed the link (the
 * Take over button on Telegram), and the page honours it once and then leaves
 * the canvas alone.
 */
export function parseChatRoute(hash: string): { agentId: string; conversationId?: string; tab?: string; approval?: string } | null {
  if (parseGroupChatRoute(hash)) return null;
  const match = /^#\/chat\/([^/?]+)(?:\/([^/?]+))?(?:\?(.*))?$/.exec(hash);
  if (!match) return null;
  try {
    const query = new URLSearchParams(match[3] ?? '');
    const tab = query.get('tab');
    // `?approval=<id>`: a notification's "See" on a card raised here; the page puts the dock in front.
    const approval = query.get('approval');
    return {
      agentId: decodeURIComponent(match[1]!),
      ...(match[2] ? { conversationId: decodeURIComponent(match[2]) } : {}),
      ...(tab ? { tab } : {}),
      ...(approval ? { approval } : {}),
    };
  } catch { return null; }
}

/** A group's chat: `#/chat/g/<groupId>[/<conversationId>]`. The `g` keeps it apart from an agent id. */
export function groupChatRoute(groupId: string, conversationId?: string | null): string {
  return `#/chat/g/${encodeURIComponent(groupId)}${conversationId ? `/${encodeURIComponent(conversationId)}` : ''}`;
}

export function parseGroupChatRoute(hash: string): { groupId: string; conversationId?: string } | null {
  const match = /^#\/chat\/g\/([^/?]+)(?:\/([^/?]+))?(?:\?.*)?$/.exec(hash);
  if (!match) return null;
  try {
    return { groupId: decodeURIComponent(match[1]!), ...(match[2] ? { conversationId: decodeURIComponent(match[2]) } : {}) };
  } catch { return null; }
}

/** An agent's page, on a tab, and on a part of that tab (Setup has three). */
export function agentRoute(agentId: string, tab?: string, section?: string): string {
  return `${AGENTS_ROUTE}/${encodeURIComponent(agentId)}${tab ? `/${tab}${section ? `/${section}` : ''}` : ''}`;
}

export function parseAgentRoute(hash: string): { agentId: string; tab?: string; section?: string } | null {
  const match = /^#\/agents\/([^/]+)(?:\/([a-z-]+)(?:\/([a-z-]+))?)?$/.exec(hash);
  if (!match || match[1] === CATALOGUE_SEGMENT) return null;
  try {
    return {
      agentId: decodeURIComponent(match[1]!),
      ...(match[2] ? { tab: match[2] } : {}),
      ...(match[3] ? { section: match[3] } : {}),
    };
  } catch { return null; }
}

/**
 * The agent catalogue: `#/agents/catalogue`, and one package's page under it
 * (`#/agents/catalogue/<name>`, the link withbuddi.com's "Add in buddi"
 * opens). `catalogue` is never an agent id: a package name is kebab-case and
 * the agent page's parser steps aside for it.
 */
const CATALOGUE_SEGMENT = 'catalogue';
export const CATALOGUE_ROUTE = `${AGENTS_ROUTE}/${CATALOGUE_SEGMENT}`;

export function catalogueRoute(name?: string | null): string {
  return name ? `${CATALOGUE_ROUTE}/${encodeURIComponent(name)}` : CATALOGUE_ROUTE;
}

/** A package's page with its install sheet open (the front desk's "Add Chef", Telegram's link). */
export function catalogueInstallRoute(name: string): string {
  return `${catalogueRoute(name)}?add=1`;
}

/** Does this hash ask for this package's install sheet open (`?add=1`)? */
export function catalogueAddRequested(hash: string, name: string): boolean {
  const match = /^#\/agents\/catalogue\/([a-z0-9-]+)\?(?:.*&)?add=1(?:&|$)/.exec(hash);
  return match?.[1] === name;
}

export function parseCatalogueRoute(hash: string): { name?: string } | null {
  const match = /^#\/agents\/catalogue(?:\/([a-z0-9-]+))?(?:\?.*)?$/.exec(hash);
  if (!match) return null;
  return match[1] ? { name: match[1] } : {};
}

export function transcriptRoute(conversationId: string): string {
  return `${ACTIVITY_ROUTE}/conversations/${encodeURIComponent(conversationId)}`;
}

/* ------------------------------------------------------------------ *
 * Plugin pages
 *
 * A plugin's screens are data (`docs/plugin-pages.md`), and so are their
 * routes: `#/p/<plugin>/<page>` for a rail place, one more segment for the
 * item a list-detail is showing, and `#/settings/<plugin>[.<page>]` for a
 * settings tab. Nothing here knows a plugin by name — the descriptor says
 * which words go in the hash.
 * ------------------------------------------------------------------ */

/** The prefix every plugin place sits under, kept clear of the core places. */
export const PLUGIN_ROUTE = '#/p';

export function pluginPageRoute(plugin: string, page: string, item?: string | null): string {
  const base = `${PLUGIN_ROUTE}/${encodeURIComponent(plugin)}/${encodeURIComponent(page)}`;
  return item ? `${base}/${encodeURIComponent(item)}` : base;
}

export function parsePluginPageRoute(hash: string): { plugin: string; page: string; item?: string } | null {
  const match = /^#\/p\/([^/?]+)\/([^/?]+)(?:\/([^/?]+))?(?:\?.*)?$/.exec(hash);
  if (!match) return null;
  try {
    return {
      plugin: decodeURIComponent(match[1]!),
      page: decodeURIComponent(match[2]!),
      ...(match[3] ? { item: decodeURIComponent(match[3]) } : {}),
    };
  } catch {
    return null;
  }
}

/**
 * A plugin's settings tab: `#/settings/p.<plugin>[.<page>]`.
 *
 * Always prefixed, even for a plugin with one page. Without the `p.` a plugin
 * called `memory` or `backup` would answer on a core section's own hash and
 * both would draw, stacked; with it, the two namespaces cannot meet at all and
 * nothing has to be reserved.
 */
export const PLUGIN_SETTINGS_PREFIX = 'p.';

/**
 * A plugin settings tab's hash. Without a `page` it is the plugin's own
 * `#/settings/p.<plugin>`, which Settings sends on to the plugin's first
 * settings tab (`resolvePluginSettingsRoute`) when no tab carries the
 * plugin's name — so the route resolves either way.
 */
export function pluginSettingsRoute(plugin: string, page: string = plugin, params?: Record<string, string>): string {
  const query = params ? new URLSearchParams(params).toString() : '';
  return `${SETTINGS_ROUTE}/${encodeURIComponent(pluginSettingsTab(plugin, page))}${query ? `?${query}` : ''}`;
}

/**
 * Where a plugin settings hash that names no tab of that plugin should go:
 * `#/settings/p.news` (or a tab since removed) opens the plugin's first
 * settings tab, its parameters kept. Null when the hash is not a plugin
 * settings route, already names a tab, or the plugin has no settings tab
 * (yet: the list may still be loading), so the caller leaves it alone.
 */
export function resolvePluginSettingsRoute(
  hash: string,
  settingsPages: ReadonlyArray<{ plugin: string; id: string }>,
): string | null {
  const located = parsePluginSettingsRoute(hash);
  if (!located) return null;
  const own = settingsPages.filter((page) => page.plugin === located.plugin);
  if (own.length === 0 || own.some((page) => page.id === located.page)) return null;
  const params = pluginRouteParams(hash);
  return pluginSettingsRoute(located.plugin, own[0]!.id, Object.keys(params).length > 0 ? params : undefined);
}

/**
 * The page parameters a plugin page's hash carries after `?`:
 * `#/settings/p.email.settings?account=<id>&set=password` lands with that
 * row's form open. Empty when there are none.
 */
export function pluginRouteParams(hash: string): Record<string, string> {
  const at = hash.indexOf('?');
  if (at === -1) return {};
  try {
    const out: Record<string, string> = {};
    for (const [key, value] of new URLSearchParams(hash.slice(at + 1))) if (value !== '') out[key] = value;
    return out;
  } catch {
    return {};
  }
}

export function parsePluginSettingsRoute(hash: string): { plugin: string; page: string } | null {
  const match = /^#\/settings\/p\.([^/?.]+)(?:\.([^/?.]+))?(?:\?.*)?$/.exec(hash);
  if (!match) return null;
  const plugin = decodeURIComponent(match[1]!);
  return { plugin, page: match[2] ? decodeURIComponent(match[2]) : plugin };
}

/** The tab id a plugin settings page answers to. */
export function pluginSettingsTab(plugin: string, page: string): string {
  return `${PLUGIN_SETTINGS_PREFIX}${plugin}${page === plugin ? '' : `.${page}`}`;
}

export function settingsRoute(section?: string): string {
  return section ? `${SETTINGS_ROUTE}/${section}` : SETTINGS_ROUTE;
}

/**
 * Settings → Model accounts with one account open:
 * `#/settings/accounts?account=<id>`. Where the recovery checklist sends the
 * owner to paste a key again.
 */
export function accountRoute(accountId: string): string {
  return `${settingsRoute('accounts')}?account=${encodeURIComponent(accountId)}`;
}

/** The account a model-accounts hash opens, or null. */
export function parseAccountRoute(hash: string): string | null {
  const match = /^#\/settings\/accounts\?(.*)$/.exec(hash);
  if (!match) return null;
  try {
    return new URLSearchParams(match[1]).get('account') || null;
  } catch {
    return null;
  }
}

/** The value of `key` in a `#/settings/<section>?…` hash, or null. */
function settingsParam(hash: string, section: string, key: string): string | null {
  const match = new RegExp(`^#/settings/${section}\\?(.*)$`).exec(hash);
  if (!match) return null;
  try {
    return new URLSearchParams(match[1]).get(key) || null;
  } catch {
    return null;
  }
}

/**
 * Settings → Connections with one connection's sheet open:
 * `#/settings/connections?connection=<id>`. Where the recovery checklist sends
 * the owner to sign in again or give a program's variable again.
 */
export function connectionRoute(connectionId: string): string {
  return `${settingsRoute('connections')}?connection=${encodeURIComponent(connectionId)}`;
}

/**
 * The pairing code a Browser & apps hash carries (`#/settings/computer?code=482913`,
 * from a `buddi://settings/browser?code=…` link), as six digits, or null.
 */
export function parsePairingCode(hash: string): string | null {
  const code = (settingsParam(hash, 'computer', 'code') ?? settingsParam(hash, 'browser', 'code') ?? '').replace(/[\s-]/g, '');
  return /^\d{6}$/.test(code) ? code : null;
}

/**
 * The same hash without its pairing code (`#/settings/computer?code=482913` →
 * `#/settings/computer`), other parameters kept; any other hash unchanged. A
 * used code must not stay in the address, where a reload (or buddi.app's
 * restored route) would type a dead code in again.
 */
export function withoutPairingCode(hash: string): string {
  const match = /^(#\/settings\/(?:computer|browser))\?(.*)$/.exec(hash);
  if (!match) return hash;
  let params: URLSearchParams;
  try { params = new URLSearchParams(match[2]); } catch { return hash; }
  if (!params.has('code')) return hash;
  params.delete('code');
  const rest = params.toString();
  return rest ? `${match[1]}?${rest}` : match[1] as string;
}

/** The connection a connections hash opens, or null. */
export function parseConnectionRoute(hash: string): string | null {
  return settingsParam(hash, 'connections', 'connection');
}

/** Settings → Browser & apps (route id `computer`). `#/browser` and `#/settings/browser` land here too. */
export const LOOKING_ROUTE = settingsRoute('computer');


/**
 * Settings → Keys and secrets with one secret's Replace value open:
 * `#/settings/secrets?secret=<name>`. Where a secret's value is given
 * again after a restore.
 */
export function secretRoute(name: string): string {
  return `${settingsRoute('secrets')}?secret=${encodeURIComponent(name)}`;
}

/** The secret a secrets hash opens, or null. */
export function parseSecretRoute(hash: string): string | null {
  return settingsParam(hash, 'secrets', 'secret');
}

/** Settings → Keys and secrets with the add form open: the page header's Add a secret. */
export const SECRETS_ADD_ROUTE = `${settingsRoute('secrets')}?add=1`;

/** Whether a secrets hash asks for the add form. */
export function parseSecretsAdd(hash: string): boolean {
  return settingsParam(hash, 'secrets', 'add') === '1';
}

/**
 * Settings → Plugins with one install staged, the way a market link stages it:
 * `#/settings/plugins?install=<npm>@<version>`.
 */
export function pluginInstallRoute(spec: string): string {
  return `${settingsRoute('plugins')}?install=${encodeURIComponent(spec)}`;
}

/** Settings → Plugins on its Browse tab. */
export const PLUGINS_BROWSE_ROUTE = `${settingsRoute('plugins')}?tab=browse`;

/** Browse's kind filter: All, Plugins, Widgets (`&kind=widgets`), or the catalogue's Agents (`&kind=agents`). */
export type BrowseKind = 'all' | 'plugins' | 'widgets' | 'agents';
export function pluginsBrowseRoute(kind: BrowseKind = 'all'): string {
  return kind === 'all' ? PLUGINS_BROWSE_ROUTE : `${PLUGINS_BROWSE_ROUTE}&kind=${kind}`;
}

/**
 * Settings → Proposals, optionally filtered to one plugin's rules:
 * `#/settings/proposals?plugin=<name>`. The name comes from wherever the
 * link was drawn (a plugin page's own scope), never from this file.
 */
export function proposalsRoute(plugin?: string | null): string {
  return `${settingsRoute('proposals')}${plugin ? `?plugin=${encodeURIComponent(plugin)}` : ''}`;
}

/** The plugin a proposals hash is filtered to, or null. */
export function parseProposalsFilter(hash: string): string | null {
  const match = /^#\/settings\/proposals\?(.*)$/.exec(hash);
  if (!match) return null;
  try {
    return new URLSearchParams(match[1]).get('plugin') || null;
  } catch {
    return null;
  }
}

/** The query of a `#/settings/plugins?…` hash, or null for any other hash. */
function pluginsQuery(hash: string): URLSearchParams | null {
  const match = /^#\/settings\/plugins\?(.*)$/.exec(hash);
  if (!match) return null;
  try {
    return new URLSearchParams(match[1]);
  } catch {
    return null;
  }
}

/**
 * The spec a market "Install in buddi" link asks for:
 * `#/settings/plugins?install=<npm>@<version>`. Staging it is the whole act;
 * the staged card and its approvals are the same as any install.
 */
export function parsePluginsInstall(hash: string): string | null {
  const spec = pluginsQuery(hash)?.get('install')?.trim();
  return spec ? spec : null;
}

/** Which kind Browse opens on: `&kind=plugins|agents`, else All. */
export function parseBrowseKind(hash: string): BrowseKind {
  const kind = pluginsQuery(hash)?.get('kind');
  return kind === 'plugins' || kind === 'widgets' || kind === 'agents' ? kind : 'all';
}

/** Which tab of Settings → Plugins a hash opens: `?tab=browse`, else Installed. */
export function parsePluginsTab(hash: string): 'installed' | 'browse' {
  const query = pluginsQuery(hash);
  if (query?.get('install')) return 'installed';
  return query?.get('tab') === 'browse' ? 'browse' : 'installed';
}

/** The primary places, in rail order. */
export const PLACES = [
  { route: HOME_ROUTE, label: 'Home' },
  { route: CHAT_ROUTE, label: 'Chat' },
  { route: AGENTS_ROUTE, label: 'Agents' },
  { route: ACTIVITY_ROUTE, label: 'Activity' },
  { route: FILES_ROUTE, label: 'Files' },
  { route: SETTINGS_ROUTE, label: 'Settings' },
] as const;

/**
 * The settings sections' groups, in the order the Settings list reads them.
 * The plugins' own pages join the last group, after "All plugins".
 */
export const SETTINGS_GROUPS = [
  { id: 'you', label: 'You' },
  { id: 'access', label: 'Models and access' },
  { id: 'running', label: 'Running' },
  { id: 'plugins', label: 'Plugins' },
] as const;

export type SettingsGroup = (typeof SETTINGS_GROUPS)[number]['id'];

/**
 * The core settings sections, in list order. The id is the hash
 * (`#/settings/<id>`) and never changes; the label is only what is drawn —
 * `you` reads "Profile" and still answers on `#/settings/you`.
 */
export const SETTINGS_SECTIONS = [
  { id: 'you', label: 'Profile', group: 'you' },
  { id: 'appearance', label: 'Appearance', group: 'you' },
  { id: 'notifications', label: 'Notifications', group: 'you' },
  { id: 'telegram', label: 'Telegram', group: 'you' },
  { id: 'memory', label: 'Memory', group: 'you' },
  { id: 'proposals', label: 'Proposals', group: 'you' },
  { id: 'accounts', label: 'Model accounts', group: 'access' },
  { id: 'computer', label: 'Browser & apps', group: 'access' },
  { id: 'secrets', label: 'Keys and secrets', group: 'access' },
  { id: 'connections', label: 'Connections', group: 'access' },
  { id: 'lock', label: 'Lock screen', group: 'access' },
  { id: 'api', label: 'API tokens', group: 'access' },
  { id: 'watchers', label: 'Watchers', group: 'running' },
  { id: 'backup', label: 'Backup', group: 'running' },
  { id: 'system', label: 'System', group: 'running' },
  { id: 'plugins', label: 'All plugins', group: 'plugins' },
] as const satisfies ReadonlyArray<{ id: string; label: string; group: SettingsGroup }>;

/** The section a settings hash opens: the core id or the plugin tab id, `you` when it names none. */
export function settingsSectionOf(hash: string): string {
  return /^#\/settings\/([a-z0-9.-]+)/.exec(hash)?.[1] ?? 'you';
}

/** Settings → Notifications, scrolled to the last twenty: where the lock screen's count opens. */
export const NOTIFICATIONS_RECENT_ROUTE = '#/settings/notifications/recent';

/** Where the recovery banner sends the owner, and where a restore is started. */
export const BACKUP_ROUTE = settingsRoute('backup');

/**
 * The old monitoring hashes, and where each now lives. A conversation link
 * keeps its id; everything else is a page whose content moved.
 *
 * The mail hashes are here for a different reason: the Mail place and the
 * Email settings section are no longer compiled in at all — they are a
 * plugin's own pages now (`docs/plugin-pages.md`) — and the routes they
 * used to answer to are in bookmarks, in the owner's history, and in every
 * "open in buddi" link Telegram has ever sent. So `#/email/<threadId>` is
 * still a conversation, and it still lands on the same one; it simply lands on
 * the page the email plugin contributes. This is the only place in
 * `packages/web` that names a plugin, and it names it as a *string from the
 * past* rather than as something the dashboard knows about.
 */
export function legacyRedirect(hash: string): string | null {
  const conversation = /^#\/conversations\/(.+)$/.exec(hash);
  if (conversation) return transcriptRoute(decodeURIComponent(conversation[1]!));
  const mail = /^#\/email(?:\/([^/?]+))?(?:\?.*)?$/.exec(hash);
  if (mail) {
    try {
      return pluginPageRoute('email', 'mail', mail[1] ? decodeURIComponent(mail[1]) : null);
    } catch {
      return pluginPageRoute('email', 'mail');
    }
  }
  if (hash === '#/settings/email') return pluginSettingsRoute('email', 'settings');
  // `buddi://settings/browser?code=…` (buddi.app's link) and the extension say
  // "browser"; the page's id is `computer`. The query comes along.
  const browser = /^#\/settings\/browser(\?.*)?$/.exec(hash);
  if (browser) return `${settingsRoute('computer')}${browser[1] ?? ''}`;
  const map: Record<string, string> = {
    '#/overview': HOME_ROUTE,
    '#/approvals': HOME_ROUTE,
    '#/events': `${ACTIVITY_ROUTE}/events`,
    '#/jobs': `${ACTIVITY_ROUTE}/jobs`,
    '#/conversations': ACTIVITY_ROUTE,
    '#/missions': `${AGENTS_ROUTE}?tab=missions`,
    '#/offers': `${AGENTS_ROUTE}?tab=offers`,
    '#/reminders': `${AGENTS_ROUTE}?tab=reminders`,
    '#/providers': settingsRoute('accounts'),
    '#/browser': settingsRoute('computer'),
    '#/sentinels': settingsRoute('watchers'),
    '#/settings/sentinels': settingsRoute('watchers'),
  };
  return map[hash] ?? null;
}

/** Which place a hash belongs to, for the rail's "where am I". */
export function placeOf(hash: string): string {
  if (hash === '' || hash === '#' || hash === HOME_ROUTE) return HOME_ROUTE;
  if (hash.startsWith(CHAT_ROUTE)) return CHAT_ROUTE;
  if (hash.startsWith(AGENTS_ROUTE)) return AGENTS_ROUTE;
  if (hash.startsWith(ACTIVITY_ROUTE)) return ACTIVITY_ROUTE;
  if (hash.startsWith(FILES_ROUTE)) return FILES_ROUTE;
  if (hash.startsWith(SETTINGS_ROUTE)) return SETTINGS_ROUTE;
  // A plugin place: its own route *is* its place, so the rail marks the entry
  // the descriptor put there without core knowing what it is.
  const plugin = parsePluginPageRoute(hash);
  if (plugin) return pluginPageRoute(plugin.plugin, plugin.page);
  return HOME_ROUTE;
}

/**
 * Chat, with the "New group" sheet open: where the group tip on Home points.
 * The shell opens the sheet and puts the hash back to plain Chat.
 */
export const NEW_GROUP_ROUTE = '#/chat?group=new';

/**
 * The page name a hash is reported under for the tips (`POST /api/tips/seen-page`):
 * the place, and for Settings and plugin places the section too. Never an id:
 * which agent or conversation is open is not what the tips need.
 */
export function tipsPageOf(hash: string): string | null {
  const path = hash.replace(/^#\/?/, '').split('?')[0]!.toLowerCase();
  if (path === '') return 'home';
  const [first, second] = path.split('/');
  if (!first || !/^[a-z0-9-]+$/.test(first)) return null;
  if ((first === 'settings' || first === 'p') && second && /^[a-z0-9.-]+$/.test(second)) return `${first}/${second}`;
  return first;
}
