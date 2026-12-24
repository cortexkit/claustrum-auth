import path from 'node:path'
import {
  type ActivationEffect,
  type ActivationEvent,
  type ActivationState,
  BillingAttempt,
  type CatalogTrust,
  ClaustrumAuthError,
  type CoreFetch,
  type CoreOptions,
  checkPlacement,
  cloudflareProvider,
  command,
  type createCore,
  createFetch,
  hasBillingAccessor,
  initialActivation,
  isCatalogTrustRefusal,
  isCertificateRefusal,
  type ProviderEntry,
  piEnrollment,
  SlotQueue,
  sharedCatalogTrust,
  signInText,
  startupRefusal,
  startupStep,
  startupSync,
  supportedProviders,
  transitionActivation,
  unsavedRosterCause,
  VaultCommands,
  type VaultWait,
  type VaultWaitClock,
  vaultMenuText,
  waitForRosterDiscovery,
} from '@cortexkit/claustrum-auth-core'
import { resolveClaustrumConnectionPath } from '@cortexkit/claustrum-client'
import {
  type ClaustrumConsumer,
  type ClaustrumScopedClient,
  connectClaustrumScopedClient,
  hostEnrollmentPaths,
  vaultAuthority,
} from '@cortexkit/common-auth/claustrum'
import { openPiSlot, type PiSlot } from '@cortexkit/common-auth/pi-slot'
import type {
  Api,
  AssistantMessageEventStream,
  Model,
  Provider,
  SimpleStreamOptions,
  TranscriptContext,
} from '@earendil-works/pi-ai'
import { getModels, streamSimple } from '@earendil-works/pi-ai/compat'
import {
  type ExtensionAPI,
  type ExtensionContext,
  getAgentDir,
} from '@earendil-works/pi-coding-agent'
import { FlagStore } from './flags.js'
import {
  activationRefusals,
  consentText,
  consentTitle,
  enteredText,
  enterFailedText,
  enterIncompleteText,
  exitFailedText,
  refusalText,
  releasedText,
  releaseKeptText,
  releaseNoPlaceholderText,
  unknownProvider,
  unsavedRosterText,
  usage,
} from './messages.js'
import {
  mirroredModels,
  ownedModels,
  type ServedApi,
  servedApis,
} from './models.js'
import { refusalResponse, streamWithRefusals } from './refusal-stream.js'

export type ClaustrumCore = ReturnType<typeof createCore>
export interface PiExtensionOptions {
  createCore(options: CoreOptions): ClaustrumCore
  /** Replaces the Claustrum connection; the production entry never sets it. */
  connect?: () => Promise<ClaustrumScopedClient>
  /** How often vault mode and routable accounts are checked again. */
  syncIntervalMs?: number
  /**
   * The table `createCore` serves, read for the providers the plugin adds to
   * Pi itself (`mirror`); the production entry serves the shipped table.
   */
  table?: readonly ProviderEntry[]
  /** Test seam; the production entry uses the process's shared check. */
  catalogTrust?: CatalogTrust
  /** Test seam: the timers that limit how long `/claustrum` waits. */
  waitClock?: VaultWaitClock
}

type Authority = 'host' | 'vault' | 'local' | 'unreadable'

interface Served {
  provider: string
  entry: ProviderEntry
  // Every api served while the vault owns the provider, the main one first.
  apis: readonly [ServedApi, ...ServedApi[]]
  placeholder: string
  slot: PiSlot
  consumer: ClaustrumConsumer
  state: ActivationState
  registered?: 'available' | 'owned'
  // An absent override leaves Pi's own catalog in place.
  registeredModels?: string
  // The provider's models as Pi composed them while it was not owned.
  models: Model<Api>[]
  // The provider as Pi composed it while it was not owned, for one that needs
  // a whole provider registered (`#ownedProvider`).
  composed?: Provider
  marks: Map<string, number>
  lastEnter?: 'entered' | 'failed' | 'incomplete'
  lastExit?: 'cleared' | 'nothing-to-do'
}

/** The api_key Pi keeps in a provider's slot while the vault serves it. */
export const placeholderKey = (provider: string) =>
  `cortexkit-claustrum-auth-v1-${provider}`

// Core rethrows errors from the serving loop through the credential redactor,
// which keeps an error's name and string code but not its class, so refusals
// are recognised by those two fields. A consumer refusal keeps its `kind`
// there but not its class, so the kind decides first.
function refusalCode(error: unknown): string | undefined {
  const kind = ownKind(error)
  if (kind !== undefined) return consumerRefusal(kind)
  if (!(error instanceof Error)) return undefined
  const code = (error as { code?: unknown }).code
  if (error.name === 'ClaustrumAuthError' && typeof code === 'string')
    return code
  if (error.name === 'ClaustrumCredentialError' && code === 'needs_reauth')
    return 'key-refused'
  if (error.name === 'ClaustrumUnreachableError') return 'vault-unreachable'
  if (error.name === 'ClaustrumConsumerError') return 'vault-refused'
  return undefined
}

// Read only a field the error holds itself: a getter could run anything, and
// an inherited value belongs to some other object.
function ownKind(error: unknown): string | undefined {
  if (!(error instanceof Error)) return undefined
  try {
    const descriptor = Object.getOwnPropertyDescriptor(error, 'kind')
    return typeof descriptor?.value === 'string' ? descriptor.value : undefined
  } catch {
    // An exotic object, such as a Proxy, may refuse the lookup.
    return undefined
  }
}

function consumerRefusal(kind: string) {
  switch (kind) {
    case 'unavailable':
      return 'vault-unreachable'
    case 'not-active':
      return 'vault-mode-off'
    case 'route-unavailable':
      return 'route-gone'
    case 'route-declined':
      return 'no-vault-account'
    default:
      return 'vault-refused'
  }
}

function requestParts(input: string | URL | Request, init?: RequestInit) {
  return {
    url: new URL(input instanceof Request ? input.url : input),
    headers: new Headers(
      init?.headers ?? (input instanceof Request ? input.headers : undefined),
    ),
  }
}

class PiRuntime {
  readonly served = new Map<string, Served>()
  readonly queue = new SlotQueue()
  #pi: ExtensionAPI
  #ctx: ExtensionContext
  #core: ClaustrumCore
  #flags: FlagStore
  #authority: () => Promise<Authority>
  #trust: CatalogTrust
  #notLocal = false
  #syncing = false
  #modelsReadiness: 'pending' | 'ready' | 'retry' | undefined
  #timer: ReturnType<typeof setInterval> | undefined
  #latestRefusal = new Map<string, string>()

  constructor(
    pi: ExtensionAPI,
    ctx: ExtensionContext,
    core: ClaustrumCore,
    flags: FlagStore,
    authority: () => Promise<Authority>,
    trust: CatalogTrust,
  ) {
    this.#pi = pi
    this.#ctx = ctx
    this.#core = core
    this.#flags = flags
    this.#authority = authority
    this.#trust = trust
  }

  setContext(ctx: ExtensionContext) {
    this.#ctx = ctx
  }

  add(served: Served) {
    this.served.set(served.provider, served)
  }

  // Queue slot changes, registrations and explicit registry refreshes so
  // providers in this process never compete for Pi's auth.json lock.
  dispatch(served: Served, event: ActivationEvent) {
    return this.queue.run(async () => {
      const {
        registered,
        registeredModels,
        state: { routable },
      } = served
      const result = await this.#handle(served, event)
      // An unsuccessful activation can restore the old registration. Only
      // the final registration matters, but a provider can gain or lose vault
      // routes without changing its registration or slot.
      const modelsChanged =
        result.slotChanged ||
        routable !== served.state.routable ||
        (!registered && !!served.registered) ||
        registeredModels !== served.registeredModels
      return { ...result, modelsChanged }
    })
  }

  async #handle(served: Served, event: ActivationEvent) {
    const result = transitionActivation(served.state, event)
    served.state = result.state
    let slotChanged = false
    for (const effect of result.effects)
      if (await this.#effect(served, effect)) slotChanged = true
    // Automatic refusals have no command to report them. Explicit activation
    // refusals are reported by use(), which has the command's context.
    if (result.refusal === 'consent-required' && event.type !== 'activate')
      this.#ctx.ui.notify(
        activationRefusals['consent-required'](served.provider),
        'error',
      )
    return { ...result, slotChanged }
  }

  async #effect(served: Served, effect: ActivationEffect) {
    switch (effect) {
      case 'register-available':
        this.#register(served, 'available')
        return
      case 'register-owned':
        this.#register(served, 'owned')
        return
      case 'persist-flags':
        try {
          await this.#flags.set(served.provider, {
            consented: served.state.consented,
            released: served.state.released,
          })
        } catch {
          this.#ctx.ui.notify(
            `claustrum-auth could not save the ${served.provider} settings; they apply until Pi restarts.`,
            'warning',
          )
        }
        return
      case 'refresh-registry':
        await this.refreshRegistry()
        return
      case 'enter-slot': {
        let outcome: { success: boolean; wrote: boolean }
        try {
          await served.slot.enterVault()
          served.lastEnter = 'entered'
          outcome = { success: true, wrote: true }
        } catch {
          // Keep the owned form if the placeholder was installed or if the
          // slot could not be read. Never let Pi send the vault placeholder.
          let wrote = true
          try {
            wrote = (await served.slot.inspect()).slot === 'placeholder'
          } catch {}
          served.lastEnter = wrote ? 'incomplete' : 'failed'
          outcome = { success: false, wrote }
        }
        const result = await this.#handle(served, {
          type: 'entered',
          ...outcome,
        })
        return outcome.wrote || result.slotChanged
      }
      case 'exit-slot': {
        try {
          served.lastExit = await served.slot.exitVault()
        } catch {
          served.lastExit = undefined
        }
        const result = await this.#handle(served, {
          type: 'exited',
          success:
            served.lastExit === 'cleared' ||
            served.lastExit === 'nothing-to-do',
        })
        return served.lastExit === 'cleared' || result.slotChanged
      }
    }
  }

  async refreshRegistry() {
    try {
      await this.#ctx.modelRegistry.refresh()
    } catch {
      // Pi keeps its previous view; the next refresh picks the slot up.
    }
  }

  #register(served: Served, form: 'available' | 'owned') {
    if (form === 'owned' && served.registered !== 'owned') {
      // Read the composed models while the available form (or nothing) is
      // registered; the owned form replaces them. A provider the plugin adds
      // itself has none before its first registration and keeps the models
      // it was added with.
      const composed = startupSync('pi-models', () =>
        this.#ctx.modelRegistry.getAll(),
      ).filter((model) => model.provider === served.provider)
      if (composed.length || !served.entry.mirror) served.models = composed
      if (served.provider === cloudflareProvider || served.apis.length > 1)
        served.composed = this.#ctx.modelRegistry.getProvider(served.provider)
    }
    // Pi merges a re-registration over the previous one and keeps any field it
    // omits, so registering without `models` would keep the owned list. Only
    // removing the registration first brings back Pi's built-in and models.json
    // models (measured in the Pi spike, docs/pi-spike.md).
    if (form === 'available' && served.registered === 'owned')
      startupSync('pi-register', () =>
        this.#pi.unregisterProvider(served.provider),
      )
    const mirror = served.entry.mirror
    const composed = form === 'owned' ? served.composed : undefined
    const [api] = served.apis
    const models =
      mirror || form === 'owned'
        ? ownedModels(served.models, composed ? served.apis : [api])
        : undefined
    startupSync('pi-register', () => {
      if (composed) {
        this.#pi.registerProvider(this.#ownedProvider(served, composed))
        return
      }
      this.#pi.registerProvider(served.provider, {
        api,
        streamSimple: (model, context, options) =>
          this.stream(served, model, context, options),
        // Pi has no catalog entry for a mirrored provider, so even its
        // available form brings the name, base URL and models.
        ...(mirror
          ? {
              name: mirror.name,
              baseUrl: mirror.piBaseURL ?? mirror.baseURL,
            }
          : {}),
        ...(models ? { models } : {}),
      })
    })
    const modelSet = models
      ?.map((model) => JSON.stringify(model))
      .sort()
      .join('\n')
    served.registered = form
    served.registeredModels = modelSet
  }

  // An extension's provider settings name one api and can't change when Pi
  // counts a login as signed in. Two kinds of provider need more, so their
  // owned form registers a whole provider: a service with models on several
  // apis, and Cloudflare, whose Pi login needs an account id. The login accepts
  // the placeholder alone and hands any other key to Pi's own. Cloudflare's
  // base URL then keeps Pi's `{CLOUDFLARE_ACCOUNT_ID}` in the account's place
  // until the plugin's fetch writes the served account id there.
  #ownedProvider(served: Served, composed: Provider): Provider {
    const login = composed.auth.apiKey
    const { apis } = served
    const offered = <T extends { api: Api }>(models: readonly T[]) =>
      models.filter((model) => apis.some((api) => api === model.api))
    const models = offered(served.models)
    const stream: Provider['streamSimple'] = (model, context, options) =>
      this.stream(served, model, context, options)
    return {
      id: served.provider,
      name: composed.name,
      baseUrl: composed.baseUrl,
      headers: composed.headers,
      auth: {
        apiKey: {
          ...login,
          name: login?.name ?? composed.name,
          resolve: async (input) =>
            input.credential?.key === served.placeholder
              ? {
                  auth: { apiKey: served.placeholder },
                  source: 'stored credential',
                }
              : login?.resolve(input),
        },
      },
      chatApis: apis,
      getModels: () => models,
      getAllModels: () => models,
      // Pi adds models.json models to this list again. One on another api would
      // reach its built-in stream with the placeholder as its key.
      filterModels: (listed, credential) =>
        credential?.type === 'api_key' && credential.key === served.placeholder
          ? offered(listed)
          : listed,
      stream: (model, context, options) =>
        stream(model, context, options as SimpleStreamOptions),
      streamSimple: stream,
    }
  }

  stream(
    served: Served,
    model: Model<Api>,
    context: TranscriptContext,
    options?: SimpleStreamOptions,
  ): AssistantMessageEventStream {
    // Only the plugin's own placeholder is owned. A user's key, an env key or a
    // runtime override goes to pi-ai exactly as Pi resolved it.
    if (options?.apiKey !== served.placeholder) {
      if (!this.#trust.enabled) return streamSimple(model, context, options)
      // The model list's trust covers these requests too. Checking in fetch
      // also covers each retry the provider's SDK makes.
      const inner = options?.fetch ?? globalThis.fetch
      const checked: CoreFetch = async (input, init) =>
        (await this.#untrusted()) ?? inner(input, init)
      return streamWithRefusals(model, context, options ?? {}, checked)
    }
    const sessionId =
      options.sessionId ?? this.#ctx.sessionManager?.getSessionId()
    const routing: Parameters<typeof createFetch>[0]['routing'] = {
      sessionId,
      provider: model.provider,
      modelId: model.id,
      // Pi disables cache retention for compaction, summaries and helper calls.
      step: options.cacheRetention !== 'none' ? 'main' : undefined,
    }
    const inner = (options.fetch ?? globalThis.fetch) as CoreFetch
    if (!hasBillingAccessor())
      return streamWithRefusals(
        model,
        context,
        options,
        this.ownedFetch(served, inner, undefined, routing),
      )
    let current: BillingAttempt | undefined
    let attempt = 0
    const stream = streamWithRefusals(
      model,
      context,
      options,
      this.ownedFetch(
        served,
        inner,
        (receipt) => {
          current?.end()
          if (!sessionId || !hasBillingAccessor()) return undefined
          current = new BillingAttempt(
            served.entry,
            model.provider,
            sessionId,
            'primary',
            model.id,
            receipt,
            ++attempt,
            true,
          )
          return current
        },
        routing,
      ),
    )
    void stream.result().then(
      (message) => current?.piEnd(message.responseId, message.stopReason),
      () => current?.end(),
    )
    return stream
  }

  // The answer to a request the model list's trust check blocks, if it does.
  async #untrusted() {
    try {
      await this.#trust.assertTrusted()
      return undefined
    } catch (error) {
      if (!isCatalogTrustRefusal(error)) throw error
      return refusalResponse('catalog-trust', error.message)
    }
  }

  ownedFetch(
    served: Served,
    inner: CoreFetch,
    billing?: Parameters<typeof createFetch>[0]['billing'],
    routing?: Parameters<typeof createFetch>[0]['routing'],
  ): CoreFetch {
    const serve = createFetch({
      entry: served.entry,
      placeholder: served.placeholder,
      consumer: served.consumer,
      host: 'pi',
      fetch: inner,
      rateLimitMarks: served.marks,
      limits: () => this.#core.limits(served.provider),
      billing,
      routing,
      catalogTrust: this.#trust,
    })
    return async (input, init) => {
      if (this.#trust.enabled) {
        const refusal = await this.#untrusted()
        if (refusal) return refusal
      }
      try {
        const { url, headers } = requestParts(input, init)
        if (
          checkPlacement(url, headers, served.placeholder, served.entry) ===
          'foreign'
        )
          return await inner(input, init)
        const authority = await this.#authority()
        if (authority !== 'vault' && authority !== 'host')
          throw new ClaustrumAuthError('vault-mode-off')
        // The core owns the bounded, abort-aware first-roster wait, so Pi
        // must not spend a second request-path deadline before entering it.
        return await serve(input, init)
      } catch (error) {
        if (isCatalogTrustRefusal(error))
          return refusalResponse('catalog-trust', error.message)
        if (isCertificateRefusal(error))
          return refusalResponse('certificate', error.message)
        const code = refusalCode(error)
        if (code === 'placement-refused' || code === 'origin-refused')
          this.#latestRefusal.set(served.provider, code)
        if (code)
          return refusalResponse(
            code,
            signInText(code, refusalText(code, served.provider, served.entry)),
          )
        throw error
      }
    }
  }

  routable(served: Served) {
    try {
      return served.consumer.routingRows().length > 0
    } catch {
      return false
    }
  }

  // Follow vault mode and discovery. Automatic entry, and leaving every slot
  // when vault mode turns off, are decided by the activation state machine.
  async sync() {
    if (this.#syncing) return
    this.#syncing = true
    let modelsChanged = false
    try {
      const authority = await this.#authority()
      if (authority !== 'unreadable') {
        const notLocal = authority !== 'local'
        if (notLocal !== this.#notLocal) {
          this.#notLocal = notLocal
          for (const served of this.served.values()) {
            const result = await this.dispatch(served, {
              type: 'authority',
              vaultOn: notLocal,
            })
            if (result.modelsChanged) modelsChanged = true
          }
        }
      }
      for (const served of this.served.values()) {
        const routable =
          (authority === 'host' || authority === 'vault') &&
          this.routable(served)
        if (routable !== served.state.routable) {
          const result = await this.dispatch(served, {
            type: 'discovery',
            routable,
          })
          if (result.modelsChanged) modelsChanged = true
        }
      }
    } finally {
      try {
        if (
          this.#modelsReadiness &&
          (modelsChanged || this.#modelsReadiness !== 'ready')
        )
          await this.#refreshAndNotifyModels()
      } finally {
        this.#syncing = false
      }
    }
  }

  #refreshAndNotifyModels() {
    // Pi starts a refresh without waiting during registration. Run a local
    // refresh after all queued slot changes and their refresh effects settle.
    return this.queue.run(async () => {
      const retrying = this.#modelsReadiness === 'retry'
      try {
        await this.#ctx.modelRegistry.refresh({ allowNetwork: false })
        this.#modelsReadiness = 'ready'
      } catch {
        this.#modelsReadiness = 'retry'
      }
      // Unblock readers on the first failure, then notify again only on recovery.
      if (!retrying || this.#modelsReadiness === 'ready')
        this.#notifyModels('ready')
    })
  }

  #notifyModels(state: 'pending' | 'ready') {
    try {
      this.#ctx.ui.notify(`cortexkit:claustrum-auth:models-${state}:v1`, 'info')
    } catch {}
  }

  async start(notLocal: boolean, hosted: boolean, syncIntervalMs: number) {
    this.#notLocal = notLocal
    for (const served of this.served.values()) {
      const inspection = await this.queue
        .run(() => served.slot.inspect())
        .catch(() => undefined)
      // Guard the placeholder, including when auth.json cannot be read and
      // we cannot tell if the slot still contains it.
      const owned = !inspection || inspection.slot === 'placeholder'
      await this.dispatch(served, {
        type: 'start',
        listed: true,
        placeholder: owned,
        vaultOn: notLocal,
        hosted,
        emptySlot: inspection?.slot === 'empty',
      })
      if (served.state.status !== 'owned' || served.state.pending) continue
      if (served.state.released)
        await this.dispatch(served, { type: 'release' })
    }
    if (hosted) {
      this.#modelsReadiness = 'pending'
      this.#notifyModels('pending')
    }
    this.#core.hub.start()
    const discovery = this.#core.hub.refresh().catch(() => {})
    // The host must be able to read the current registry even if the vault
    // never answers. Later syncs can pick up discovery if it finishes late.
    const initial = hosted
      ? waitForRosterDiscovery(discovery).catch(() => {})
      : discovery
    void initial.then(() => this.sync()).catch(() => {})
    this.#timer = setInterval(() => {
      if (this.#modelsReadiness === 'pending') return
      void this.sync().catch(() => {})
    }, syncIntervalMs)
    this.#timer.unref?.()
  }

  async use(provider: string, ctx: ExtensionContext, wait: VaultWait) {
    const served = this.served.get(provider)
    if (!served) {
      ctx.ui.notify(
        unknownProvider(provider) + ([...this.served.keys()].join(', ') || '-'),
        'error',
      )
      return
    }
    const authority = await wait.for(this.#authority())
    const vaultOn = authority === 'host' || authority === 'vault'
    // The refresh joins a discovery already in flight, such as the first one
    // after Pi starts, so the decision below waits for the vault's answer.
    const listed =
      vaultOn &&
      (await wait.for(
        this.#core.hub.refresh().then(
          () => true,
          () => false,
        ),
      ))
    const unsaved = listed
      ? await wait.for(unsavedRosterCause(this.#core, provider))
      : undefined
    // The vault has answered. What follows waits for the person or changes
    // Pi's login, so it must not start late and must not be cut short.
    wait.begin()
    if (unsaved !== undefined) {
      ctx.ui.notify(unsavedRosterText(provider, unsaved), 'error')
      return
    }
    const routable = vaultOn && this.routable(served)
    let consented = served.state.consented
    if (
      vaultOn &&
      routable &&
      !consented &&
      !served.state.hosted &&
      served.state.status !== 'owned'
    ) {
      const models = ctx.modelRegistry
        .getAll()
        .filter((model) => model.provider === provider)
      const hidden = models.length - ownedModels(models, served.apis).length
      consented = await ctx.ui.confirm(
        consentTitle(provider),
        consentText(provider, hidden),
      )
      if (!consented) {
        ctx.ui.notify(activationRefusals['consent-required'](provider), 'info')
        return
      }
    }
    served.lastEnter = undefined
    const result = await this.dispatch(served, {
      type: 'activate',
      vaultOn,
      routable,
      consented,
    })
    if (result.refusal) {
      ctx.ui.notify(
        (
          activationRefusals[result.refusal] ??
          activationRefusals['no-vault-account']
        )(provider),
        'error',
      )
      return
    }
    if (served.lastEnter === 'failed')
      ctx.ui.notify(enterFailedText(provider), 'error')
    else if (served.lastEnter === 'incomplete')
      ctx.ui.notify(enterIncompleteText(provider), 'error')
    else ctx.ui.notify(enteredText(provider), 'info')
  }

  async release(provider: string, ctx: ExtensionContext) {
    const served = this.served.get(provider)
    if (!served) {
      ctx.ui.notify(
        unknownProvider(provider) + ([...this.served.keys()].join(', ') || '-'),
        'error',
      )
      return
    }
    const wasOwned = served.state.status === 'owned'
    served.lastExit = undefined
    await this.dispatch(served, { type: 'release' })
    if (served.state.status !== 'owned') {
      const text = !wasOwned
        ? releaseKeptText(provider)
        : served.lastExit === 'cleared'
          ? releasedText(provider)
          : releaseNoPlaceholderText(provider)
      ctx.ui.notify(text, 'info')
      return
    }
    ctx.ui.notify(exitFailedText(provider), 'error')
  }

  async status(ctx: ExtensionContext, wait: VaultWait, args = '') {
    // Report after any slot change already queued has finished.
    await wait.for(this.queue.run(async () => {}))
    const authority = await wait.for(this.#authority())
    const text = await vaultMenuText(
      {
        authority: async () => authority,
        hub: this.#core.hub,
        consumers: this.#core.consumers,
        latestRefusal: this.#latestRefusal,
        providerStatus: (provider) => {
          const served = this.served.get(provider)
          if (!served) return 'unavailable'
          const hidden =
            served.state.status === 'owned'
              ? served.models.length -
                ownedModels(served.models, served.apis).length
              : 0
          const count = this.routable(served)
            ? served.consumer.routingRows().length
            : 0
          return `${served.state.status}, ${count} vault account(s)${served.state.released ? ', released' : ''}${hidden ? `, ${hidden} model(s) hidden` : ''}`
        },
        wait,
      },
      args,
    )
    wait.begin()
    ctx.ui.notify(
      [
        `claustrum-auth: vault mode ${authority === 'host' || authority === 'vault' ? 'on' : authority === 'local' ? 'off' : 'unreadable'}`,
        text,
        usage,
      ].join('\n'),
      'info',
    )
  }

  async dispose() {
    if (this.#timer) clearInterval(this.#timer)
    await this.queue.run(async () => {}).catch(() => {})
    await this.#core.disposeLimits()
    await this.#core.hub.dispose()
  }
}

async function startRuntime(
  pi: ExtensionAPI,
  ctx: ExtensionContext,
  options: PiExtensionOptions,
): Promise<PiRuntime> {
  // Pi's own resolution of its folder: PI_CODING_AGENT_DIR, else the default.
  const agentDir = getAgentDir()
  const stateDir = path.join(agentDir, 'claustrum-auth')
  const paths = hostEnrollmentPaths({ stateDir, host: 'pi' })
  const authority = async (): Promise<Authority> => {
    try {
      return await vaultAuthority(paths, piEnrollment)
    } catch {
      return 'unreadable'
    }
  }
  const byProvider = new Map<string, Model<Api>[]>()
  for (const model of startupSync('pi-models', () =>
    ctx.modelRegistry.getAll(),
  )) {
    const models = byProvider.get(model.provider) ?? []
    models.push(model)
    byProvider.set(model.provider, models)
  }
  const table = options.table ?? supportedProviders
  const apis = new Map<string, readonly ServedApi[]>()
  for (const [provider, models] of byProvider) {
    const entry = table.find((entry) => entry.hosts.pi === provider)
    const served = servedApis(entry, models)
    if (served.length) apis.set(provider, served)
  }
  // Mirror Pi's built-in catalog, not the live registry: an extension such
  // as antigravity-auth can replace the live model list of the provider.
  const mirrored = new Map<string, Model<Api>[]>()
  for (const entry of table) {
    const provider = entry.hosts.pi
    const mirror = entry.mirror
    if (!provider || !mirror) continue
    const models = mirroredModels(entry, getModels(mirror.provider))
    if (!models.length) continue
    mirrored.set(provider, models)
    apis.set(provider, [mirror.piApi])
  }
  const core = startupSync('pi-state', () =>
    options.createCore({
      stateDir,
      tokenPath: paths.tokenPath,
      connect:
        options.connect ??
        (() =>
          connectClaustrumScopedClient({
            connectionFile: resolveClaustrumConnectionPath(),
            storagePath: paths.tokenPath,
            logger: () => {},
          })),
      isCustodyActive: async () => (await authority()) !== 'local',
      onError: () => {},
      facts: { host: 'pi', catalog: [...apis.keys()].sort() },
    }),
  )
  const flags = new FlagStore(stateDir)
  await flags.load()
  const runtime = new PiRuntime(
    pi,
    ctx,
    core,
    flags,
    authority,
    options.catalogTrust ?? sharedCatalogTrust(),
  )
  const authPath = path.join(agentDir, 'auth.json')
  for (const entry of core.entries) {
    const provider = entry.hosts.pi as string
    const consumer = core.consumers.get(provider)
    const [api, ...more] = apis.get(provider) ?? []
    if (!consumer || !api) continue
    runtime.add({
      provider,
      entry,
      apis: [api, ...more],
      placeholder: placeholderKey(provider),
      slot: openPiSlot({
        authPath,
        provider,
        stashPath: path.join(stateDir, 'pi-slots', `${provider}.json`),
        placeholderKey: placeholderKey(provider),
      }),
      consumer,
      state: initialActivation('pi', flags.get(provider)),
      models: mirrored.get(provider) ?? byProvider.get(provider) ?? [],
      marks: new Map(),
    })
  }
  await startupStep('pi-start', async () => {
    const initialAuthority = await authority()
    await runtime.start(
      initialAuthority !== 'local',
      initialAuthority === 'host',
      options.syncIntervalMs ?? 5_000,
    )
  })
  return runtime
}

export function createPiExtension(options: PiExtensionOptions) {
  return function claustrumAuth(pi: ExtensionAPI): void {
    const commands = new VaultCommands(options.waitClock)
    let runtime: Promise<PiRuntime | undefined> | undefined
    let latest: ExtensionContext | undefined
    let startupFailure: string | undefined
    pi.on('session_start', async (_event, ctx) => {
      latest = ctx
      runtime ??= startRuntime(pi, ctx, options).catch((error) => {
        startupFailure = startupRefusal('pi-start', error).message
        ctx.ui.notify(startupFailure, 'error')
        return undefined
      })
      ;(await runtime)?.setContext(ctx)
    })
    pi.on('session_shutdown', async () => {
      commands.stop()
      const current = await runtime
      runtime = undefined
      startupFailure = undefined
      await current?.dispose()
    })
    pi.registerCommand(command.slice(1), {
      description: 'Serve Pi providers with keys from the Claustrum vault',
      handler: (args, ctx) => {
        latest = ctx
        return commands.run(
          args,
          (text, level) => ctx.ui.notify(text, level),
          async (wait) => {
            // A session that is still starting reads the vault enrollment.
            const current = await wait.for(Promise.resolve(runtime))
            if (!current) {
              ctx.ui.notify(
                startupFailure ??
                  'claustrum-auth is not running in this session.',
                'error',
              )
              return
            }
            current.setContext(latest ?? ctx)
            const [verb, provider, ...rest] = args.trim().split(/\s+/)
            if (verb === 'use' && provider && !rest.length)
              await current.use(provider, ctx, wait)
            else if (verb === 'release' && provider && !rest.length) {
              // Releasing asks the vault nothing, so it has no limit from here.
              wait.begin()
              await current.release(provider, ctx)
            } else await current.status(ctx, wait, args)
          },
        )
      },
    })
  }
}
