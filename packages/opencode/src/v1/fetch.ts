import {
  type AccountLimits,
  type CatalogTrust,
  type CoreFetch,
  createFetch,
  hasVaultRoutingAccessor,
  isCatalogTrustRefusal,
  isCertificateRefusal,
  keyPlacement,
  type ProviderEntry,
  type ServingConsumer,
} from '@cortexkit/claustrum-auth-core'
import { hostEnvironment, shadowedVariable } from './effective.js'
import { refusalMessage, shadowedMessage } from './messages.js'
import { placeholderFor } from './placeholder.js'

// Shared internally with the core, without adding a public error code. Only
// an exhausted first-roster deadline suppresses the on-demand discovery.
const firstRosterTimeout = Symbol.for('claustrum-auth:first-roster-timeout')
const rosterChoiceUsed = Symbol.for('claustrum-auth:roster-choice-used')

// The refusals for want of a usable key, which another discovery may change.
const discoverable = new Set([
  'no-vault-account',
  'accounts-not-ready',
  'roster-pending',
  'roster-unsaved',
])

// A local refusal the user sees as the request's error. Its message is one of
// the fixed texts in messages.ts and never carries request data or a secret.
export class ClaustrumRefusal extends Error {
  constructor(
    readonly code: string,
    message: string,
    cause?: unknown,
  ) {
    super(message, { cause })
    this.name = 'ClaustrumRefusal'
  }
}

export interface ProviderFetchOptions {
  provider: string
  entry: ProviderEntry
  consumer: ServingConsumer
  // The `options.fetch` another plugin's config hook set before this one, if
  // any. It still handles every request this plugin does not own.
  previous?: CoreFetch
  // The transport for owned requests; defaults to the global fetch.
  transport?: CoreFetch
  // The provider's catalog environment variable names, for the request-time
  // shadow check.
  envNames: () => Promise<readonly string[]>
  env?: () => Readonly<Record<string, string | undefined>>
  rateLimitMarks?: Map<string, number>
  limits?: () => Promise<AccountLimits>
  platform?: NodeJS.Platform
  // Asked when an owned request finds no usable key: is vault mode off,
  // does a discovery fail because the vault is unreachable, or did one just
  // succeed? A process that has never listed (a vault down since start) then
  // reports the outage instead of an empty roster.
  discover?: () => Promise<'off' | 'unreachable' | 'listed'>
  onRefusal?: (code: string) => void
  catalogTrust?: CatalogTrust
}

// The `provider.<P>.options.fetch` the config hook installs. Classification,
// placement, origin, failover, manual redirects and redaction are the core
// fetch's; this adds the OpenCode 1 environment check and the user's text.
export function providerFetch(options: ProviderFetchOptions): CoreFetch {
  const rateLimitMarks = options.rateLimitMarks ?? new Map<string, number>()
  const previous: CoreFetch =
    options.previous ?? ((input, init) => globalThis.fetch(input, init))
  const transport: CoreFetch =
    options.transport ?? ((input, init) => globalThis.fetch(input, init))
  const attempt = async (
    input: Parameters<CoreFetch>[0],
    init?: RequestInit,
  ) => {
    let shadowed: string | undefined
    const headers = new Headers(
      init?.headers ?? (input instanceof Request ? input.headers : undefined),
    )
    let modelId = ''
    const body = init?.body
    const placeholder = placeholderFor(options.provider)
    const placed = hasVaultRoutingAccessor()
      ? keyPlacement(headers, placeholder, options.entry)
      : undefined
    if (placed === 'x-goog-api-key') {
      // Gemini names the model in the path, `/models/<id>:generateContent`,
      // not in the body.
      const url = new URL(input instanceof Request ? input.url : input)
      const match = /\/models\/([^/:]+):/u.exec(url.pathname)
      if (match?.[1]) {
        try {
          modelId = decodeURIComponent(match[1])
        } catch {}
      }
    } else if (placed && typeof body === 'string') {
      try {
        const model: unknown = JSON.parse(body)?.model
        if (typeof model === 'string') modelId = model
      } catch {}
    } else if (placed && input instanceof Request && input.body) {
      try {
        const model: unknown = (await input.clone().json())?.model
        if (typeof model === 'string') modelId = model
      } catch {}
    }
    const core = createFetch({
      entry: options.entry,
      placeholder,
      consumer: options.consumer,
      rateLimitMarks,
      limits: options.limits,
      catalogTrust: options.catalogTrust,
      routing: {
        sessionId: headers.get('session-id') ?? undefined,
        provider: options.provider,
        modelId,
      },
      // The core passes a request it does not own on with the caller's own
      // arguments; every owned dispatch is a new Request it built.
      fetch: (next, nextInit) => {
        if (next === input && nextInit === init) {
          if (!headers.has('session-id')) return previous(next, nextInit)
          const foreign = new Request(next, nextInit)
          foreign.headers.delete('session-id')
          return previous(foreign)
        }
        const outbound = new Request(next, nextInit)
        outbound.headers.delete('session-id')
        return transport(outbound)
      },
      async effectiveCredential() {
        shadowed = shadowedVariable(
          (options.env ?? hostEnvironment)(),
          await options.envNames(),
        )
        return shadowed !== undefined
      },
    })
    try {
      return await core(input, init)
    } catch (error) {
      if (isCatalogTrustRefusal(error))
        throw new ClaustrumRefusal('catalog-trust', error.message)
      if (isCertificateRefusal(error))
        throw new ClaustrumRefusal('certificate', error.message)
      if (
        error instanceof Error &&
        error.name === 'ClaustrumAuthError' &&
        'code' in error
      ) {
        const code = String(error.code)
        if (code === 'placement-refused' || code === 'origin-refused')
          options.onRefusal?.(code)
        throw new ClaustrumRefusal(
          code,
          code === 'credential-shadowed' && shadowed
            ? shadowedMessage(options.provider, shadowed, options.platform)
            : refusalMessage(code, options.provider, options.entry),
          error.cause,
        )
      }
      const kind = vaultFailure(error)
      if (kind)
        throw new ClaustrumRefusal(kind, refusalMessage(kind, options.provider))
      throw error
    }
  }
  return async (input, init) => {
    try {
      return await attempt(input, init)
    } catch (error) {
      if (
        !(error instanceof ClaustrumRefusal) ||
        !discoverable.has(error.code) ||
        error.cause === firstRosterTimeout ||
        error.cause === rosterChoiceUsed ||
        !options.discover
      )
        throw error
      // The core refuses before buffering or reading anything, so a request
      // whose body is a string or absent can be tried once more.
      const replayable =
        !(input instanceof Request) &&
        (init?.body === undefined ||
          init.body === null ||
          typeof init.body === 'string')
      const state = await options.discover()
      if (state === 'off' || state === 'unreachable')
        throw new ClaustrumRefusal(
          state === 'off' ? 'vault-mode-off' : 'vault-unreachable',
          refusalMessage(
            state === 'off' ? 'vault-mode-off' : 'vault-unreachable',
            options.provider,
          ),
        )
      // A list that arrived only now is asked again even when it is empty, so
      // the refusal names a missing key instead of a missing list.
      const roster = options.consumer.snapshot?.()
      if (
        replayable &&
        !roster?.saved &&
        ((error.code.startsWith('roster-') && roster) ||
          options.consumer.routingRows().length)
      )
        return await attempt(input, init)
      throw error
    }
  }
}

// The consumer's own refusals that mean the vault cannot serve this request.
// Their library text is replaced by the plugin's fixed text for the user. A
// route the vault no longer serves (disabled, removed or changed after the
// roster read) fails at authorize, which is past that read and short of the
// send, so it is told apart from a roster that listed no account.
function vaultFailure(error: unknown) {
  if (!(error instanceof Error) || !('kind' in error)) return undefined
  if (error.kind === 'unavailable') return 'vault-unreachable'
  if (error.kind === 'not-active') return 'vault-mode-off'
  if (error.kind === 'route-unavailable') return 'route-gone'
  return undefined
}
