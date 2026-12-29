import {
  type CatalogTrust,
  type CoreLimits,
  type CoreOptions,
  cloudflareAccountVariable,
  cloudflareProvider,
  command,
  hasListedRoster,
  hasVaultHost,
  listedAccountIds,
  opencodeEnrollment,
  type ProviderEntry,
  reservedProviders,
  unsavedRosterCause,
  vaultMenuText,
} from '@cortexkit/claustrum-auth-core'
import { resolveClaustrumConnectionPath } from '@cortexkit/claustrum-client'
import {
  type ClaustrumConsumer,
  type ClaustrumDiscoveryHub,
  type ClaustrumScopedClient,
  classifyVaultFailure,
  connectClaustrumScopedClient,
  hostEnrollmentPaths,
  vaultAuthority,
} from '@cortexkit/common-auth/claustrum'
import type { Hooks, PluginInput } from '@opencode-ai/plugin'
import { opencodeStateDir } from '../state-dir.js'
import {
  type ActivationContext,
  type AuthApi,
  commandHelp,
  releaseProvider,
  useProvider,
} from './activation.js'
import { hostEnvironment } from './effective.js'
import { providerFetch } from './fetch.js'
import { ReleasedFlags } from './flags.js'
import { hostAuthApi } from './host-auth.js'
import { mirroredModels } from './mirror.js'
import { opencodeAuthFile } from './paths.js'
import { isPlaceholderEntry } from './placeholder.js'

type Env = Readonly<Record<string, string | undefined>>
type Core = {
  hub: ClaustrumDiscoveryHub
  consumers: ReadonlyMap<string, ClaustrumConsumer>
  entries: readonly ProviderEntry[]
  memberErrors: Map<string, unknown>
} & CoreLimits

export interface OpenCode1PluginOptions {
  // The supported-provider table and the core built from it. The published
  // entry passes the shipped table; only the unpublished test entry passes
  // fixture services.
  table: readonly ProviderEntry[]
  createCore: (options: CoreOptions) => Core
  env?: () => Env
  stateDir?: () => string
  authFile?: () => string
  connect?: () => Promise<ClaustrumScopedClient>
  isCustodyActive?: () => Promise<boolean>
  authApi?: (input: PluginInput) => AuthApi
  platform?: NodeJS.Platform
  // Test seam; the published entry uses the process's shared check.
  catalogTrust?: CatalogTrust
}

export const commandName = command.slice(1)
const handled = '__CLAUSTRUM_AUTH_COMMAND_HANDLED__'

type Shared = { core: Core; holders: number }
// OpenCode 1 runs a plugin once per project instance, all in one process. The
// hub is the process's only vault connection, so instances with the same
// state share it through a process-wide registry.
const registryKey = Symbol.for('cortexkit.claustrum-auth.opencode1-hubs')
const processState = globalThis as typeof globalThis & {
  [registryKey]?: Map<string, Shared>
}
const registry = processState[registryKey] ?? new Map<string, Shared>()
processState[registryKey] = registry

type ProviderBlock = {
  env?: unknown
  options?: Record<string, unknown>
  [key: string]: unknown
}

export async function opencode1Hosts(
  options: OpenCode1PluginOptions,
  input: PluginInput,
): Promise<Hooks> {
  const env = options.env ?? (() => process.env)
  const stateDir = options.stateDir
    ? options.stateDir()
    : await opencodeStateDir(env())
  const paths = hostEnrollmentPaths({ stateDir, host: 'opencode' })
  const isCustodyActive =
    options.isCustodyActive ??
    (async () => (await vaultAuthority(paths, opencodeEnrollment)) !== 'local')
  const catalog = options.table
    .map((entry) => entry.hosts.opencode1)
    .filter((id): id is string => !!id)
  const connectionFile = hasVaultHost()
    ? undefined
    : resolveClaustrumConnectionPath()
  const key = JSON.stringify([
    'claustrum-auth',
    hasVaultHost() ? 'host' : connectionFile,
    stateDir,
    paths.tokenPath,
    catalog,
  ])
  let shared = registry.get(key)
  if (!shared) {
    const core = options.createCore({
      stateDir,
      tokenPath: paths.tokenPath,
      connect:
        options.connect ??
        (() =>
          connectClaustrumScopedClient({
            connectionFile: connectionFile ?? resolveClaustrumConnectionPath(),
          })),
      isCustodyActive,
      // The plugin cannot see OpenCode 1's models catalog from its config
      // hook, so the table stands in for it: an entry gets an opencode1 id
      // only once OpenCode 1's catalog is known to carry that provider.
      facts: { host: 'opencode1', catalog },
    })
    core.hub.start()
    shared = { core, holders: 0 }
    registry.set(key, shared)
  }
  shared.holders++
  const { core } = shared
  const listed = new Map(
    core.entries.flatMap((entry) => {
      const id = entry.hosts.opencode1
      return id && !reservedProviders.some((reserved) => reserved === id)
        ? [[id, entry] as const]
        : []
    }),
  )
  const auth = (options.authApi ?? defaultAuthApi(options, env))(input)
  const flags = new ReleasedFlags(stateDir)
  const configEnv = new Map<string, readonly string[]>()
  const configApiKey = new Set<string>()
  const configBaseURL = new Set<string>()
  const latestRefusal = new Map<string, string>()
  let catalogEnv: Promise<Map<string, readonly string[]>> | undefined
  const lookupCatalogEnv = async () => {
    const result = (await input.client.provider.list()) as {
      data?: { all?: { id: string; env?: string[] }[] }
    }
    const all = result.data?.all
    if (!all) throw new Error('provider list unavailable')
    return new Map(all.map((provider) => [provider.id, provider.env ?? []]))
  }
  // The provider's environment variable names: the config block's own `env`
  // and the host catalog's, read once from the host's provider list.
  const envNames = async (provider: string) => {
    const names = new Set(configEnv.get(provider) ?? [])
    try {
      catalogEnv ??= lookupCatalogEnv()
      for (const name of (await catalogEnv).get(provider) ?? []) names.add(name)
    } catch {
      catalogEnv = undefined
    }
    // The catalog lists Cloudflare's account id beside its key variable. It
    // names an account and is no key, so it never shadows the vault's.
    if (provider === cloudflareProvider) names.delete(cloudflareAccountVariable)
    return [...names]
  }
  const routableRows = (provider: string) => {
    const consumer = core.consumers.get(provider)
    return {
      routable: hasListedRoster(consumer) && !!consumer?.routingRows().length,
      accountId: listedAccountIds(consumer)[0],
    }
  }
  const context: ActivationContext = {
    auth,
    flags,
    listed: (provider) => listed.has(provider),
    async vault(provider) {
      const vaultOn = await isCustodyActive()
      if (!vaultOn) return { vaultOn, routable: false }
      try {
        await core.hub.refresh()
      } catch {
        // An unreachable vault leaves the last committed roster in place.
        return { vaultOn, ...routableRows(provider) }
      }
      const unsaved = await unsavedRosterCause(core, provider)
      if (unsaved !== undefined) return { vaultOn, routable: false, unsaved }
      return { vaultOn, ...routableRows(provider) }
    },
    env: () => hostEnvironment(env() as NodeJS.ProcessEnv),
    envNames,
    configApiKey: (provider) => configApiKey.has(provider),
    accountConfigured: (provider) =>
      !!hostEnvironment(env() as NodeJS.ProcessEnv)[
        cloudflareAccountVariable
      ] || configBaseURL.has(provider),
    platform: options.platform,
  }

  // One discovery on demand, for an owned request that found no account.
  const discover = async () => {
    if (!(await isCustodyActive())) return 'off' as const
    try {
      await core.hub.refresh()
      return 'listed' as const
    } catch (error) {
      return classifyVaultFailure(error) === 'unreachable'
        ? ('unreachable' as const)
        : ('listed' as const)
    }
  }

  async function show(sessionID: string, text: string) {
    await input.client.session
      .promptAsync({
        path: { id: sessionID },
        body: { noReply: true, parts: [{ type: 'text', text, ignored: true }] },
      })
      .catch(() => {})
  }

  // A provider no OpenCode 1 catalog carries (google-platform) is declared in
  // the config hook with its base URL and an empty model list. OpenCode 1
  // builds config providers after it runs the plugins' `provider` hooks, and
  // a `provider` hook is the one place a plugin sees the catalog's models, so
  // the hook of the mirrored provider fills that list and the driver in from
  // the host's own provider and returns its models unchanged.
  const mirrors = [...listed].flatMap(([provider, entry]) =>
    entry.mirror ? [{ provider, entry }] : [],
  )
  const mirrorTargets = new Map<string, ProviderBlock>()
  const mirrorFrom = mirrors[0]?.entry.mirror?.provider
  const providerHook: Hooks['provider'] = mirrorFrom
    ? {
        id: mirrorFrom,
        async models(provider) {
          for (const { provider: id, entry } of mirrors) {
            const block = mirrorTargets.get(id)
            if (!block || entry.mirror?.provider !== mirrorFrom) continue
            const mirrored = mirroredModels(entry, provider.models)
            if (!mirrored.npm) continue
            block.npm ??= mirrored.npm
            const target = block.models as Record<string, unknown>
            for (const [modelID, model] of Object.entries(mirrored.models))
              target[modelID] ??= model
          }
          return provider.models
        },
      }
    : undefined

  return {
    ...(providerHook ? { provider: providerHook } : {}),
    async 'chat.headers'(input, output) {
      // Carry host identity through the SDK to our fetch, never to a provider.
      if (listed.has(input.model.providerID))
        output.headers['session-id'] = input.sessionID
    },
    async config(config) {
      const commands = (config.command ?? {}) as Record<string, unknown>
      config.command = {
        ...commands,
        [commandName]: {
          template: commandName,
          description:
            'claustrum-auth plugin: status, accounts, refusals, reorder, use or release a provider.',
        },
      } as typeof config.command
      const loose = config as { provider?: Record<string, ProviderBlock> }
      loose.provider ??= {}
      const providers = loose.provider
      for (const [provider, entry] of listed) {
        providers[provider] ??= {}
        const block = providers[provider]
        block.options ??= {}
        const blockOptions = block.options
        const mirror = entry.mirror
        if (mirror) {
          block.api ??= mirror.baseURL
          block.name ??= mirror.name
          block.models ??= {}
          if (typeof block.models === 'object' && block.models !== null)
            mirrorTargets.set(provider, block)
        }
        if (Array.isArray(block.env))
          configEnv.set(
            provider,
            block.env.filter(
              (name): name is string => typeof name === 'string',
            ),
          )
        if (blockOptions.apiKey !== undefined) configApiKey.add(provider)
        if (blockOptions.baseURL) configBaseURL.add(provider)
        const consumer = core.consumers.get(provider)
        if (!consumer) continue
        const previous =
          typeof blockOptions.fetch === 'function'
            ? (blockOptions.fetch as typeof fetch)
            : undefined
        const limits = core.limits
        blockOptions.fetch = providerFetch({
          provider,
          entry,
          consumer,
          limits: limits ? () => limits(provider) : undefined,
          previous,
          envNames: () => envNames(provider),
          env: () => hostEnvironment(env() as NodeJS.ProcessEnv),
          platform: options.platform,
          discover,
          onRefusal: (code) => latestRefusal.set(provider, code),
          catalogTrust: options.catalogTrust,
        })
      }
    },
    async 'command.execute.before'(hook) {
      if (hook.command !== commandName) return
      const [action, provider, ...rest] = hook.arguments.trim().split(/\s+/u)
      let text: string
      if (
        (action === 'use' || action === 'release') &&
        provider &&
        !rest.length
      ) {
        try {
          const outcome =
            action === 'use'
              ? await useProvider(context, provider)
              : await releaseProvider(context, provider)
          text = outcome.message
        } catch (error) {
          text = `claustrum-auth: ${action} ${provider} failed: ${error instanceof Error ? error.message : String(error)}`
        }
      } else if (
        !action ||
        ['status', 'accounts', 'refusals', 'reorder'].includes(action)
      ) {
        text = await vaultMenuText(
          {
            authority: async () => {
              if (options.isCustodyActive && !hasVaultHost())
                return (await isCustodyActive()) ? 'vault' : 'local'
              return vaultAuthority(paths, opencodeEnrollment)
            },
            hub: core.hub,
            consumers: core.consumers,
            latestRefusal,
            providerStatus: async (id) => {
              if (isPlaceholderEntry(await auth.read(id), id)) return 'owned'
              return (await flags.isReleased(id)) ? 'released' : 'available'
            },
          },
          hook.arguments,
        )
        text += `\n${commandHelp()}`
      } else text = commandHelp()
      await show(hook.sessionID, text)
      // OpenCode 1 has no way for a command hook to finish a command without
      // a model turn, so the handled command ends with this fixed error.
      throw new Error(handled)
    },
    async dispose() {
      const current = registry.get(key)
      if (!current || --current.holders > 0) return
      registry.delete(key)
      await current.core.disposeLimits?.()
      await current.core.hub.dispose()
    },
  }
}

function defaultAuthApi(options: OpenCode1PluginOptions, env: () => Env) {
  return (input: PluginInput) =>
    hostAuthApi(
      input.client,
      input.serverUrl,
      options.authFile ?? (() => opencodeAuthFile(env())),
      env,
    )
}
