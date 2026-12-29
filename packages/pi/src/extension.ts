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
  hasListedRoster,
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
import {
  type Api,
  type AssistantMessageEventStream,
  lazyStream,
  type Model,
  type Provider,
  type SimpleStreamOptions,
  type TranscriptContext,
} from '@earendil-works/pi-ai'
import {
  getApiProvider,
  getApiProviders,
  getModels,
  streamSimple,
} from '@earendil-works/pi-ai/compat'
import {
  type ExtensionAPI,
  type ExtensionContext,
  getAgentDir,
  type ProviderConfig,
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
import {
  refusalResponse,
  type StreamStart,
  streamWithRefusals,
} from './refusal-stream.js'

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
  // Every api served while the vault owns the provider, the main one first,
  // counted anew when the models change.
  apis: readonly [ServedApi, ...ServedApi[]]
  placeholder: string
  slot: PiSlot
  consumer: ClaustrumConsumer
  state: ActivationState
  registered?: 'available' | 'owned'
  // An absent override leaves Pi's own catalog in place.
  registeredModels?: string
  // The models Pi has for the provider without the owned form, as last read.
  models: readonly Model<Api>[]
  // The provider as Pi composed it without the owned form. Its `getModels()`
  // follows Pi's built-in catalog while that form is registered, but its
  // models.json entry stays as it was.
  composed?: Provider
  // What Pi keeps of the owned form. Another value there means that another
  // extension registered the provider since.
  registration?: Registration
  // The whole provider registered while the vault does not own it, with the
  // model list's trust check in front of every api (`#registerChecked`).
  checked?: Provider
  marks: Map<string, number>
  lastEnter?: 'entered' | 'failed' | 'incomplete'
  lastExit?: 'cleared' | 'nothing-to-do'
}

type Registration = Provider | ProviderConfig

// `/reload` starts the extension anew while Pi keeps the owned form of the
// previous run registered. That form's stream carries the provider Pi composed
// without it, so the new run doesn't take the filtered list for Pi's own.
const composedKey = Symbol.for('cortexkit.claustrum-auth.pi-composed')

const composedOf = (registration: Registration | undefined) =>
  (registration?.streamSimple as { [composedKey]?: Provider } | undefined)?.[
    composedKey
  ]

const modelSet = (models: readonly unknown[]) =>
  models
    .map((model) => JSON.stringify(model))
    .sort()
    .join('\n')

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
    if (form === 'owned' && served.registered !== 'owned')
      this.#readComposed(served)
    // Pi merges a re-registration over the previous one and keeps any field it
    // omits, so registering without `models` would keep the owned list. Only
    // removing the registration first brings back Pi's built-in and models.json
    // models (measured in the Pi spike, docs/pi-spike.md).
    if (form === 'available' && served.registered === 'owned')
      startupSync('pi-register', () =>
        this.#pi.unregisterProvider(served.provider),
      )
    const mirror = served.entry.mirror
    const whole =
      served.provider === cloudflareProvider || served.apis.length > 1
    const composed = form === 'owned' && whole ? served.composed : undefined
    const [api] = served.apis
    const models =
      mirror || form === 'owned'
        ? ownedModels(served.models, composed ? served.apis : [api])
        : undefined
    served.checked = undefined
    startupSync('pi-register', () => {
      // Provider settings name one api, so on their own they put the trust
      // check in front of that one only. A mirrored provider needs no more: its
      // models are the plugin's own, all on that api. Settings from another
      // extension must stay: a whole provider would drop them, and with them
      // headers, or even the address, of a person's own requests.
      const checkAll =
        this.#trust.enabled &&
        form === 'available' &&
        !mirror &&
        !this.#ctx.modelRegistry.getRegisteredProviderConfig(served.provider)
      if (composed) {
        this.#pi.registerProvider(this.#ownedProvider(served, composed))
        return
      }
      this.#pi.registerProvider(served.provider, {
        api,
        streamSimple:
          form === 'owned'
            ? this.#ownedStream(served)
            : (model, context, options) =>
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
      if (checkAll) this.#registerChecked(served)
    })
    served.registered = form
    served.registeredModels = models && modelSet(models)
    if (form === 'owned')
      served.registration = this.#registration(served.provider)
  }

  #registration(provider: string): Registration | undefined {
    const registry = this.#ctx.modelRegistry
    return (
      registry.getRegisteredNativeProvider(provider) ??
      registry.getRegisteredProviderConfig(provider)
    )
  }

  // Reads the models while the available form (or nothing) is registered; the
  // owned form replaces them. A provider the plugin adds itself has none before
  // its first registration and keeps the models it was added with.
  #readComposed(served: Served) {
    const { provider } = served
    const { mirror } = served.entry
    const registry = this.#ctx.modelRegistry
    const previous = mirror
      ? undefined
      : composedOf(this.#registration(provider))
    served.composed = previous ?? registry.getProvider(provider)
    const models =
      previous?.getModels() ??
      startupSync('pi-models', () => registry.getAll()).filter(
        (model) => model.provider === provider,
      )
    if (models.length || !mirror) this.#setModels(served, models)
  }

  #setModels(served: Served, models: readonly Model<Api>[]) {
    served.models = models
    const [api, ...more] = servedApis(served.entry, models)
    if (api) served.apis = [api, ...more]
  }

  // Pi learns models while it runs: a refresh can load a newer catalog into a
  // built-in provider. An owned form holds a copy of the list, so it is
  // registered again when that list has changed. Returns whether any was.
  #followModels() {
    return this.queue.run(async () => {
      let changed = false
      // A provider that another extension registered since is left alone. The
      // plugin's own additions (`mirror`) aren't copies of a list Pi updates.
      for (const served of this.served.values())
        if (
          served.registered === 'owned' &&
          !served.entry.mirror &&
          this.#registration(served.provider) === served.registration &&
          this.#follow(served)
        )
          changed = true
      return changed
    })
  }

  #follow(served: Served) {
    const { entry, models, apis, composed } = served
    try {
      const listed = composed?.getModels() ?? []
      const listedApis = servedApis(entry, listed)
      // With nothing left to serve there is no owned form to register.
      if (!listedApis.length) return false
      const changed =
        modelSet(ownedModels(listed, listedApis)) !== served.registeredModels
      this.#setModels(served, listed)
      if (changed) this.#register(served, 'owned')
      return changed
    } catch {
      // Pi checks settings before it changes anything, so the last registration
      // is still in place. The next check tries again.
      served.models = models
      served.apis = apis
      return false
    }
  }

  // Registers what Pi composed from the plugin's settings again as a whole
  // provider, with the trust check in front of its streams and everything else
  // handed on: models, logins, catalog refresh and the streams themselves.
  #registerChecked(served: Served) {
    const composed = this.#ctx.modelRegistry.getProvider(served.provider)
    if (!composed) return
    served.checked = {
      ...composed,
      // Pi sends a model on an api missing here to pi-ai directly. A
      // models.json edited later can add a model on any of them.
      chatApis: getApiProviders().map(({ api }) => api),
      stream: (model, context, options) =>
        this.#trusted(model, options as SimpleStreamOptions, (checked) =>
          composed.stream(model, context, checked as typeof options),
        ),
      streamSimple: (model, context, options) =>
        this.#trusted(model, options, (checked) =>
          composed.streamSimple(model, context, checked),
        ),
    }
    this.#pi.registerProvider(served.checked)
  }

  // Pi drops the checked provider when another extension registers the same
  // provider later. That extension's settings then stay as they are, with the
  // plugin's added only where they leave a field out: the merge Pi makes when
  // the plugin has registered settings alone. Another extension's whole
  // provider replaces the plugin's settings too, so it is left alone.
  #yieldReplaced() {
    const registry = this.#ctx.modelRegistry
    for (const served of this.served.values()) {
      const { provider, checked } = served
      if (!checked) continue
      const native = registry.getRegisteredNativeProvider(provider)
      if (native === checked) continue
      served.checked = undefined
      if (native) continue
      const settings = registry.getRegisteredProviderConfig(provider)
      if (!settings) this.#register(served, 'available')
      else if (!settings.streamSimple)
        startupSync('pi-register', () =>
          this.#pi.registerProvider(provider, {
            api: settings.api ?? served.apis[0],
            streamSimple: (model, context, options) =>
              this.stream(served, model, context, options),
          }),
        )
    }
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
    const stream = this.#ownedStream(served)
    // A key given to Pi for one run (`--api-key`) wins over the placeholder and
    // makes models.json models on other apis usable. Pi hands those to pi-ai
    // itself, so under the trust check they come here and get handed on after.
    const { enabled } = this.#trust
    const unserved = (model: Model<Api>) =>
      enabled && !apis.some((api) => api === model.api)
        ? getApiProvider(model.api)
        : undefined
    const streamSimple: Provider['streamSimple'] = (
      model,
      context,
      options,
    ) => {
      const api = unserved(model)
      return api
        ? this.#trusted(model, options, (checked) =>
            api.streamSimple(model, context, checked),
          )
        : stream(model, context, options)
    }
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
      chatApis: enabled ? getApiProviders().map(({ api }) => api) : apis,
      getModels: () => models,
      getAllModels: () => models,
      // Pi adds models.json models to this list again. One on another api would
      // reach its built-in stream with the placeholder as its key.
      filterModels: (listed, credential) =>
        credential?.type === 'api_key' && credential.key === served.placeholder
          ? offered(listed)
          : listed,
      stream: (model, context, options) => {
        const api = unserved(model)
        return api
          ? this.#trusted(model, options as SimpleStreamOptions, (checked) =>
              api.stream(model, context, checked),
            )
          : stream(model, context, options as SimpleStreamOptions)
      },
      streamSimple: Object.assign(streamSimple, {
        [composedKey]: served.composed,
      }),
      // Pi refreshes a provider's catalog only through the provider registered
      // for it. Without these two it would never load a newer list.
      refreshModelsAuth: composed.refreshModelsAuth,
      refreshModels: composed.refreshModels,
    }
  }

  #ownedStream(served: Served) {
    const stream: Provider['streamSimple'] = (model, context, options) =>
      this.stream(served, model, context, options)
    return Object.assign(stream, { [composedKey]: served.composed })
  }

  stream(
    served: Served,
    model: Model<Api>,
    context: TranscriptContext,
    options?: SimpleStreamOptions,
  ): AssistantMessageEventStream {
    const start: StreamStart = (options) =>
      streamSimple(model, context, options)
    // Only the plugin's own placeholder is owned. A user's key, an env key or a
    // runtime override goes to pi-ai exactly as Pi resolved it.
    if (options?.apiKey !== served.placeholder) {
      // The model list's trust covers these requests too.
      return this.#trust.enabled
        ? this.#trusted(model, options, start)
        : start(options)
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
        options,
        this.ownedFetch(served, inner, undefined, routing),
        start,
      )
    let current: BillingAttempt | undefined
    let attempt = 0
    const stream = streamWithRefusals(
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
      start,
    )
    void stream.result().then(
      (message) => current?.piEnd(message.responseId, message.stopReason),
      () => current?.end(),
    )
    return stream
  }

  // A stream that starts, and sends each request, only while the model list is
  // trusted. The check before the start covers an api that never uses the fetch
  // it is given; the one in fetch covers each retry the provider's SDK makes.
  #trusted(
    model: Model<Api>,
    options: SimpleStreamOptions | undefined,
    start: StreamStart,
  ): AssistantMessageEventStream {
    return lazyStream(
      model,
      async () => {
        await this.#trust.assertTrusted()
        // pi-ai's Bedrock stream fails when it is given a fetch.
        if (model.api === 'bedrock-converse-stream') return start(options)
        const inner = options?.fetch ?? globalThis.fetch
        const checked: CoreFetch = async (input, init) =>
          (await this.#untrusted()) ?? inner(input, init)
        return streamWithRefusals(options ?? {}, checked, start)
      },
      undefined,
      options?.signal,
    )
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
      return (
        hasListedRoster(served.consumer) &&
        served.consumer.routingRows().length > 0
      )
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
      this.#yieldReplaced()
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
      if (await this.#followModels()) modelsChanged = true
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
