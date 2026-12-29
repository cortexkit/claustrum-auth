import {
  type CatalogTrust,
  ClaustrumAuthError,
  type CoreLimits,
  certificateRefusal,
  cloudflareProvider,
  command,
  type HostFacts,
  hasListedRoster,
  isCatalogTrustText,
  isCertificateText,
  keyPlacement,
  listedAccountIds,
  type MenuConsumer,
  type MenuHub,
  type Placement,
  type ProviderEntry,
  pluginId,
  redactError,
  reservedProviders,
  type ServingConsumer,
  sharedCatalogTrust,
  unsavedRosterCause,
  VaultCommands,
  type VaultWaitClock,
  vaultMenuText,
  waitForSavedRosterOrDiscovery,
} from '@cortexkit/claustrum-auth-core'
import {
  type ClaustrumDiscoveryHub,
  connectVaultHost,
} from '@cortexkit/common-auth/claustrum'
import {
  installOpenCode2Auth,
  type OpenCode2AuthInstallation,
  placeholderSecret,
  registerOpenCode2AuthMethods,
} from '@cortexkit/common-auth/opencode2'
import type { Plugin } from '@opencode/plugin'
import { seedAccountId } from './account-id.ts'
import {
  checkOwnedHandshake,
  createHandshakeState,
  createVaultAdapter,
  redactFrame,
  socketKey,
  type VaultAttempt,
} from './adapter.ts'
import {
  accountMissingText,
  noAccountText,
  placementText,
  unreachableText,
  unsavedRosterText,
  vaultOffText,
} from './messages.ts'
import { addMirror } from './mirror.ts'

/** The login method id every served provider gets on OpenCode 2. */
export const vaultMethodId = 'claustrum-auth'
export const vaultMethodLabel = 'Claustrum vault (claustrum-auth plugin)'

/** What the entry builds once the host's catalog is known. */
export interface ServerCore extends CoreLimits {
  hub: Pick<ClaustrumDiscoveryHub, 'start' | 'refresh' | 'dispose'> & MenuHub
  consumers: ReadonlyMap<string, ServingConsumer & MenuConsumer>
  entries: readonly ProviderEntry[]
  /** Each member's latest failure, as `createCore` records it. */
  memberErrors: Map<string, unknown>
}

export interface ServerDeps {
  /** The supported-provider table this build serves from. */
  table: readonly ProviderEntry[]
  /** Builds the hub and its members for the providers this host knows. */
  createCore(facts: HostFacts): ServerCore
  /** This host's account mode, read fresh for each operation. */
  authority(): Promise<'host' | 'vault' | 'local' | 'unreadable'>
  now?: () => number
  /** Errors that never reach the host: discovery, 401 reports. */
  onError?: (error: unknown) => void
  /** Test seam for the HTTP transport used by dedicated key headers. */
  fetchHeaderKey?: (request: Request, init: RequestInit) => Promise<Response>
  /** Test seam: sees every installation the entry makes. */
  observe?: (
    provider: string,
    installation: OpenCode2AuthInstallation<never, VaultAttempt>,
  ) => void
  /** Test seam; the published entry uses the process's shared check. */
  catalogTrust?: CatalogTrust
  /** Test seam: the timers that limit how long `/claustrum` waits. */
  waitClock?: VaultWaitClock
}

export type SetupContext = Pick<
  Plugin.Context,
  'session' | 'event' | 'integration' | 'provider' | 'command'
>

/**
 * Which of `ids` the host's catalog holds, and under which integration. The
 * host's provider lookup reads the whole catalog, inactive providers
 * included, after every plugin's and the configuration's transforms.
 */
async function catalogFacts(
  ctx: SetupContext,
  ids: readonly string[],
): Promise<HostFacts> {
  const integrations: Record<string, string> = {}
  for (const id of ids) {
    let info: { id?: string; integrationID?: string } | undefined
    try {
      const found = (await ctx.provider.get({ providerID: id })) as unknown as {
        data?: typeof info
      } & typeof info
      info = found?.data ?? found
    } catch {
      continue
    }
    if (info?.id === id) integrations[id] = info.integrationID ?? id
  }
  return {
    host: 'opencode2',
    catalog: Object.keys(integrations).sort(),
    integrations,
  }
}

// The headers other than Authorization a key of this provider can go out in.
// HTTP clients drop only Authorization on a cross-origin redirect, so the
// plugin sends a request with such a header itself and follows no redirect.
const keyHeaders = (entry: ProviderEntry) =>
  (entry.placements ?? [entry.placement ?? 'bearer']).filter(
    (kind): kind is Exclude<Placement, 'bearer'> => kind !== 'bearer',
  )

/**
 * Sets the OpenCode 2 entry up. At start, every supported provider of the
 * table gets the vault login method and a gated installation, whether or not
 * the vault answers now, so the user can activate it once the vault is
 * reachable without a restart.
 *
 * The hub is built on first use (an activation or an owned request), not at
 * start: the host sets plugins up before it has applied the configuration's
 * providers, and the hub's members and classification depend on which
 * providers the catalog holds.
 */
export async function setupServer(ctx: SetupContext, deps: ServerDeps) {
  const now = deps.now ?? Date.now
  const trust = deps.catalogTrust ?? sharedCatalogTrust()
  let closed = false
  const disposers: (() => void | Promise<void>)[] = []
  const commands = new VaultCommands(deps.waitClock)
  const cleanup = async () => {
    closed = true
    commands.stop()
    for (const dispose of disposers.splice(0).reverse()) {
      try {
        await dispose()
      } catch (error) {
        deps.onError?.(error)
      }
    }
  }
  const entries = deps.table.filter((entry) => {
    const id = entry.hosts.opencode2
    return id !== undefined && !reservedProviders.some((r) => r === id)
  })
  const ids = entries.map((entry) => entry.hosts.opencode2 as string)
  const latestRefusal = new Map<string, string>()

  let core: Promise<{ built: ServerCore; discovery: Promise<void> }> | undefined
  const ready = async (signal?: AbortSignal, requestProvider?: string) => {
    signal?.throwIfAborted()
    core ??= (async () => {
      const facts = await catalogFacts(ctx, ids)
      if (closed) throw new Error('claustrum-auth plugin: stopped.')
      const built = deps.createCore(facts)
      // Installations can write final limit evidence during disposal.
      disposers.unshift(async () => {
        await built.disposeLimits?.()
        await built.hub.dispose()
      })
      built.hub.start()
      const discovery = built.hub.refresh().catch((error) => {
        deps.onError?.(error)
      })
      return { built, discovery }
    })()
    // Only the request's own saved key can bypass the startup discovery wait.
    const available = core.then(async ({ built, discovery }) => {
      if (requestProvider === undefined) await discovery
      else
        await waitForSavedRosterOrDiscovery(
          built.consumers.get(requestProvider),
          discovery,
          signal,
        )
      return built
    })
    if (!signal) return available
    // Discovery is shared across requests. Abort the hook's wait, not the refresh.
    const stopped = Promise.withResolvers<never>()
    const abort = () => stopped.reject(signal.reason)
    signal.addEventListener('abort', abort, { once: true })
    if (signal.aborted) abort()
    try {
      const built = await Promise.race([available, stopped.promise])
      signal.throwIfAborted()
      return built
    } finally {
      signal.removeEventListener('abort', abort)
    }
  }

  // OpenCode 2 activation: the host's login picker calls this, and only on
  // success stores the placeholder that makes later requests the plugin's.
  // A refusal stores nothing in the host; the message names the fix.
  async function activate(provider: string) {
    const authority = await deps.authority()
    if (authority === 'host') {
      try {
        const client = connectVaultHost('claustrum-auth')
        // The availability probe owns its client, so it closes only that client.
        await Promise.resolve(client.close()).catch(() => undefined)
      } catch {
        throw new Error(unreachableText(provider))
      }
      return
    }
    if (authority !== 'vault') throw new Error(vaultOffText(provider))
    const built = await ready()
    try {
      await built.hub.refresh()
    } catch (error) {
      deps.onError?.(error)
      throw new Error(unreachableText(provider))
    }
    const unsaved = await unsavedRosterCause(built, provider)
    if (unsaved !== undefined)
      throw new Error(unsavedRosterText(provider, unsaved))
    const consumer = built.consumers.get(provider)
    if (!consumer || consumer.routingRows().length === 0)
      throw new Error(noAccountText(provider))
    if (
      provider === cloudflareProvider &&
      listedAccountIds(consumer).length === 0
    )
      throw new Error(accountMissingText(provider))
  }

  // The account ids the vault lists for Cloudflare. Without one the host can't
  // build a request, so nothing later could tell the person why.
  async function cloudflareAccounts() {
    const consumer = (await ready()).consumers.get(cloudflareProvider)
    if (!listedAccountIds(consumer).length)
      // Asks the vault again and names what is missing.
      await activate(cloudflareProvider)
    const listed = listedAccountIds(consumer)
    if (listed.length) return listed
    throw new Error(
      hasListedRoster(consumer) && consumer?.routingRows().length
        ? accountMissingText(cloudflareProvider)
        : noAccountText(cloudflareProvider),
    )
  }

  try {
    // A provider no catalog carries is added to the host's own registry
    // first, so the host offers it and `catalogFacts` finds it.
    const mirrored = entries.filter((entry) => entry.mirror)
    if (mirrored.length) {
      const added = await ctx.provider.transform((editor) => {
        for (const entry of mirrored) addMirror(editor, entry)
      })
      disposers.push(() => added.dispose())
    }
    if (ids.includes(cloudflareProvider))
      disposers.push(...(await seedAccountId(ctx, cloudflareAccounts)))
    const registration = await ctx.command.transform((editor) => {
      editor.add({
        name: command.slice(1),
        description:
          'claustrum-auth plugin: status, accounts, refusals and reorder',
        execute: (input) => {
          const args = input.prompt.text
            .trim()
            .replace(/^\/claustrum(?:\s+|$)/u, '')
          // One message at a time, so the result never lands above the
          // progress text.
          let posted: Promise<unknown> = Promise.resolve()
          const show = async (text: string) => {
            const earlier = posted.catch(() => {})
            const post = earlier.then(() =>
              ctx.session.synthetic({
                sessionID: input.sessionID,
                text,
                delivery: input.delivery,
                resume: false,
              }),
            )
            posted = post
            await post
          }
          return commands.run(args, show, async (wait) => {
            const built = await wait.for(ready())
            const text = await vaultMenuText(
              {
                authority: deps.authority,
                hub: built.hub,
                consumers: built.consumers,
                latestRefusal,
                providerStatus: async (provider) => {
                  const active =
                    await ctx.integration.connection.active(provider)
                  const value =
                    active?.type === 'credential'
                      ? await ctx.integration.connection.resolve(active)
                      : undefined
                  return value?.type === 'oauth' &&
                    value.access === placeholderSecret(provider)
                    ? 'owned'
                    : 'available (select the vault login to activate)'
                },
                wait,
              },
              args,
            )
            wait.begin()
            await show(text)
          })
        },
      })
    })
    disposers.push(() => registration.dispose())
    for (const entry of entries) {
      const provider = entry.hosts.opencode2 as string
      const marks = new Map<string, number>()
      const methods = await registerOpenCode2AuthMethods(ctx, {
        integrationID: provider,
        methods: [],
        onLogin: () => {},
        label: vaultMethodLabel,
        now,
        vault: {
          method: { id: vaultMethodId, type: 'oauth', label: vaultMethodLabel },
          instructions:
            'No browser sign-in: the claustrum-auth plugin serves this provider from the Claustrum vault.',
          activate: () => activate(provider),
        },
      })
      disposers.push(() => methods.dispose())
      const handshakes = createHandshakeState()
      const placeholder = placeholderSecret(provider)
      const dedicated = keyHeaders(entry)
      // The keys served into a dedicated header, by which the plugin knows the
      // requests it must send itself.
      const headerKeys = new Set<string>()
      const adapter = createVaultAdapter({
        entry,
        provider,
        consumer: async (signal) =>
          (await ready(signal, provider)).consumers.get(provider),
        limits: async (signal) =>
          (await ready(signal, provider)).limits?.(provider),
        rateLimitMarks: marks,
        now,
        onError: deps.onError,
        onRefusal: (code) => latestRefusal.set(provider, code),
        handshakes,
        onHeaderKey: (secret) => headerKeys.add(secret),
        authority: deps.authority,
        catalogTrust: trust,
      })
      disposers.push(() => adapter.dispose())
      const scoped = { providerID: provider }
      const refusePlacement = () => {
        latestRefusal.set(provider, 'placement-refused')
        return new ClaustrumAuthError('placement-refused')
      }
      // Registered before the installer, whose hooks the host runs after
      // these: the model list's trust is checked first, for requests with the
      // user's own key too; an owned handshake's origin is checked here, before
      // any account is chosen or the vault read; an HTTP request of the same
      // session clears what an earlier handshake left behind.
      const handshakeHook = await ctx.session.hook(
        'experimental.ws.handshake',
        async (draft) => {
          if (trust.enabled) await trust.assertTrusted()
          const refusal = checkOwnedHandshake(
            handshakes,
            entry,
            provider,
            draft,
          )
          if (refusal) {
            latestRefusal.set(provider, 'origin-refused')
            throw refusal
          }
        },
        scoped,
      )
      disposers.push(() => handshakeHook.dispose())
      const requestHook = await ctx.session.hook(
        'http.request',
        async (draft) => {
          handshakes.pending.delete(socketKey(draft.sessionID, draft.kind))
          if (trust.enabled) await trust.assertTrusted()
          const placed = keyPlacement(draft.request.headers, placeholder, entry)
          // Older hosts cannot accept a response in this hook. Refuse before
          // the installer reads a key the host might redirect.
          if (
            placed &&
            placed !== 'bearer' &&
            !Object.hasOwn(draft, 'response')
          )
            throw refusePlacement()
        },
        scoped,
      )
      disposers.push(() => requestHook.dispose())
      if (trust.enabled) {
        // An open socket carries later model requests as frames.
        const sendHook = await ctx.session.hook(
          'experimental.ws.send',
          () => trust.assertTrusted(),
          scoped,
        )
        disposers.push(() => sendHook.dispose())
      }
      const installation = await installOpenCode2Auth<never, VaultAttempt>(
        ctx,
        adapter,
        {
          gateOnPlaceholder: {
            credential: (headers) =>
              keyPlacement(headers, placeholder, entry) && placeholder,
            refuseMisplaced: (header) => {
              latestRefusal.set(provider, 'placement-refused')
              return placementText(provider, header, entry)
            },
          },
        },
      )
      disposers.push(() => installation.dispose())
      if (trust.enabled || dedicated.length) {
        // OpenCode 2.6.6 ends a turn whose transport hook throws without asking
        // for a retry. A host that does ask gets a final no. This runs after
        // the installer, which never saw a request refused for the model list
        // and would judge the retry by an earlier one, and which leaves a
        // failed send to the host. The hook is given only the error's text, so
        // the fixed text identifies the refusal.
        const retryHook = await ctx.session.hook(
          'retry',
          (draft) => {
            const { message } = draft.error
            if (isCatalogTrustText(message) || isCertificateText(message))
              draft.decision = { retry: false }
          },
          scoped,
        )
        disposers.push(() => retryHook.dispose())
      }
      if (dedicated.length) {
        const send = await ctx.session.hook(
          'http.request',
          async (draft) => {
            const request = draft.request
            const keyHeader = dedicated.find((name) => {
              const value = request.headers.get(name)
              return value && (value === placeholder || headerKeys.has(value))
            })
            if (!keyHeader) return
            const secret = request.headers.get(keyHeader) ?? placeholder
            if (secret === placeholder || !Object.hasOwn(draft, 'response'))
              throw refusePlacement()
            try {
              // The native host transport discards Request.redirect. A
              // supplied response skips that transport and still runs its
              // response hooks with the installer's original Request.
              const response = await (deps.fetchHeaderKey ?? globalThis.fetch)(
                request,
                {
                  redirect: 'manual',
                },
              )
              Object.assign(draft, { response })
            } catch (error) {
              throw (
                certificateRefusal(error, 'OpenCode') ??
                redactError(error, [secret])
              )
            } finally {
              // Keep its identity for the response hooks, but never leave a
              // served key on a Request the native transport could send.
              request.headers.delete(keyHeader)
            }
          },
          scoped,
        )
        disposers.push(() => send.dispose())
      }
      // Registered after the installer, which reads each frame as the
      // provider sent it; the host's driver then sees it without the key.
      const receiveHook = await ctx.session.hook(
        'experimental.ws.receive',
        (draft) => {
          const frame = redactFrame(
            handshakes,
            socketKey(draft.sessionID, draft.kind),
            draft.frame,
          )
          if (frame !== draft.frame) draft.frame = frame
        },
        scoped,
      )
      disposers.push(() => receiveHook.dispose())
      deps.observe?.(provider, installation)
    }
  } catch (error) {
    await cleanup()
    throw error
  }

  return async () => {
    await cleanup()
  }
}

/** The OpenCode 2 plugin object for a given set of dependencies. */
export function createServerPlugin(deps: () => ServerDeps) {
  return {
    id: pluginId,
    setup: (ctx: Plugin.Context) => setupServer(ctx, deps()),
  }
}
