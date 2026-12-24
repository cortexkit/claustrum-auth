import type {
  ClassifyingClaustrumFamily,
  VaultRowFacts,
} from '@cortexkit/common-auth/claustrum'

export type Host = 'opencode1' | 'opencode2' | 'pi'
export type ProviderClass = 'A' | 'B' | 'C' | 'D'
export interface BillingSemantics {
  input: readonly string[]
  output: readonly string[]
  cacheRead?: readonly string[]
  cacheWrite?: readonly string[]
  reasoning?: readonly string[]
  promptIncludesCache: boolean
  reasoningIncludedInOutput?: boolean
  implicitCache?: true
  opencodeTokens?: true
}
// Standard OpenAI field meanings are assumptions where a provider only names
// the fields. Provider-specific exceptions and sources: docs/billing-reports.md.
const openAIUsage = {
  input: ['usage.prompt_tokens', 'usage.input_tokens'],
  output: ['usage.completion_tokens', 'usage.output_tokens'],
  cacheRead: [
    'usage.prompt_tokens_details.cached_tokens',
    'usage.input_tokens_details.cached_tokens',
  ],
  reasoning: [
    'usage.completion_tokens_details.reasoning_tokens',
    'usage.output_tokens_details.reasoning_tokens',
  ],
  promptIncludesCache: true,
  reasoningIncludedInOutput: true,
} satisfies BillingSemantics
// https://platform.claude.com/docs/en/api/messages/create
const anthropicUsage = {
  input: ['usage.input_tokens'],
  output: ['usage.output_tokens'],
  cacheRead: ['usage.cache_read_input_tokens'],
  cacheWrite: ['usage.cache_creation_input_tokens'],
  promptIncludesCache: false,
} satisfies BillingSemantics
// https://ai.google.dev/api/generate-content#UsageMetadata
const googleUsage = {
  input: ['usageMetadata.promptTokenCount'],
  output: ['usageMetadata.candidatesTokenCount'],
  cacheRead: ['usageMetadata.cachedContentTokenCount'],
  reasoning: ['usageMetadata.thoughtsTokenCount'],
  promptIncludesCache: true,
  reasoningIncludedInOutput: false,
} satisfies BillingSemantics
// https://ai.google.dev/api/interactions-api
const interactionsUsage = {
  input: ['usage.total_input_tokens'],
  output: ['usage.total_output_tokens'],
  cacheRead: ['usage.total_cached_tokens'],
  reasoning: ['usage.total_thought_tokens'],
  promptIncludesCache: true,
  reasoningIncludedInOutput: false,
} satisfies BillingSemantics
/** Reply protocols whose usage fields differ from OpenAI's. */
export type ReplyShape = 'messages' | 'generateContent' | 'interactions'
export interface ProviderEntry {
  service: string
  // The fleet's provider ids for this service: the vocabulary vault rows carry
  // in `provider_ids`, which fleet routing and pricing also use. They are not
  // host ids; `hosts` maps the service to each host's own id.
  ids: readonly string[]
  hosts: Partial<Record<Host, string>>
  // Exact vault credential ids served by this entry when the row carries no
  // provider id at all. Never a prefix or pattern; see the cline-pass entry.
  credentialIds?: readonly string[]
  // Paid mirrors must not admit sign-in rows or ambiguous provider lists.
  exactApiKeyRow?: true
  class: ProviderClass
  origins: readonly string[]
  // Origins a WebSocket handshake may carry the key to (`wss` only), on hosts
  // whose driver opens a socket for this provider. Kept apart from `origins`
  // so an HTTP request is never allowed
  // to a socket origin, nor a handshake to an HTTP one. Absent: every owned
  // handshake of the provider is refused before any vault read.
  handshakeOrigins?: readonly string[]
  accountPath?: readonly string[]
  chargeBasis?: 'subscription_included' | 'metered_api'
  billing?: BillingSemantics
  // For a service that answers in several protocols: how to read a reply that
  // is not OpenAI-shaped. `billing` covers the rest.
  replyBilling?: Readonly<Partial<Record<ReplyShape, BillingSemantics>>>
  // OpenCode only: the models.dev driver packages (a model's own
  // `provider.npm`, else the provider's `npm`) whose models are refused,
  // because that host's driver sends the key in a header `placement` or
  // `placements` does not allow. Requests are still judged by their headers
  // alone; this records the outcome for `providers.json`, and the real-host
  // tests check it against the drivers. Absent for a host: none is refused.
  refusedPackages?: Partial<Record<Exclude<Host, 'pi'>, readonly string[]>>
  // The outbound key header. `bearer` (the default) is `Authorization: Bearer`.
  placement?: Placement
  // Instead of `placement`, for a service that takes the key in several
  // headers: a request keeps the one its driver chose for the placeholder.
  placements?: readonly Placement[]
  // A key in `x-goog-api-key` goes only to Gemini's generateContent API, and
  // with this also to Google's Interactions API.
  googleInteractions?: true
  // Set for a provider no host catalog carries under this id: the plugin adds
  // it to each host itself, named `mirror.name`, with the models of the
  // host's own provider `mirror.provider` (minus ids starting with one of
  // `mirror.skipPrefixes`), driven by that provider's native driver. Pi can
  // override the base URL when its driver supplies the version path itself.
  mirror?: {
    provider: 'google' | 'openai' | 'anthropic'
    name: string
    baseURL: string
    skipPrefixes?: readonly string[]
    piApi: 'google-generative-ai' | 'openai-responses' | 'anthropic-messages'
    piBaseURL?: string
  }
}
export type Placement = 'bearer' | 'x-goog-api-key' | 'x-api-key'
export interface HostFacts {
  host: Host
  catalog: readonly string[]
  integrations?: Readonly<Record<string, string>>
}

// OpenCode Go and Zen: each model picks its own protocol and driver, and so
// the key header and the usage fields of the reply. OpenCode documents every
// protocol (https://opencode.ai/v2/docs/console/api/inference/).
const opencodeService = {
  billing: { ...openAIUsage, opencodeTokens: true },
  replyBilling: {
    messages: anthropicUsage,
    generateContent: googleUsage,
    interactions: interactionsUsage,
  },
  placements: ['bearer', 'x-api-key', 'x-goog-api-key'],
  googleInteractions: true,
  class: 'A',
  origins: ['https://opencode.ai'],
} satisfies Partial<ProviderEntry>

// Enable a service only after each supported host proves key placement,
// origin and redirect refusal, and error redaction, then sends a real request
// with an enrolled vault credential (design section 14.4, steps 1-6).
//
// A vault row names its service by fleet id (`ids`); the plugin maps that id
// to the running host's id (`hosts`). The vault owner never retags rows for
// the plugin, so a fleet id this table does not know is refused as
// `unsupported-provider` rather than guessed.
//
// Origins are the API hosts the provider's own documentation names. A path is
// never part of an origin, so `https://api.deepseek.com` also covers requests
// to `/v1/chat/completions`. Most entries use `Authorization: Bearer`; the
// Google and Anthropic API-key entries name their own headers in `placement`,
// Fireworks takes a bearer or `x-api-key`, and the two OpenCode services take
// any of the three (`placements`).
//
// Sources per entry are recorded in `docs/providers.md`, with the exact page
// each one was taken from.
export const supportedProviders: readonly ProviderEntry[] = [
  {
    service: 'cerebras',
    // One key can use trial, PayGo, or Code Pro: https://www.cerebras.ai/pricing and https://www.cerebras.ai/code
    // Automatic caching: https://inference-docs.cerebras.ai/capabilities/prompt-caching
    billing: { ...openAIUsage, implicitCache: true },
    ids: ['cerebras'],
    hosts: { opencode1: 'cerebras', opencode2: 'cerebras', pi: 'cerebras' },
    class: 'A',
    origins: ['https://api.cerebras.ai'],
  },
  {
    // Cline's documented base URL is `https://api.cline.bot/api/v1`.
    //
    // The vault row `apikey:cline-pass` deliberately carries no provider id:
    // with one, fleet routing picked it and sent fleet workers to it. The row
    // stays unmapped so fleet routing never picks it, and the plugin serves it
    // through this exact credential id instead, only while the row has no
    // provider ids.
    service: 'cline-pass',
    // Flat ClinePass key: https://docs.cline.bot/getting-started/clinepass.md
    chargeBasis: 'subscription_included',
    billing: { ...openAIUsage },
    ids: ['cline-pass'],
    credentialIds: ['apikey:cline-pass'],
    hosts: { opencode1: 'cline-pass', opencode2: 'cline-pass' },
    class: 'A',
    origins: ['https://api.cline.bot'],
  },
  {
    service: 'deepseek',
    // Pay-per-token API keys: https://api-docs.deepseek.com/quick_start/pricing
    chargeBasis: 'metered_api',
    // Automatic context caching: https://api-docs.deepseek.com/guides/kv_cache
    billing: {
      ...openAIUsage,
      cacheRead: ['usage.prompt_cache_hit_tokens', ...openAIUsage.cacheRead],
      implicitCache: true,
    },
    ids: ['deepseek'],
    hosts: { opencode1: 'deepseek', opencode2: 'deepseek', pi: 'deepseek' },
    class: 'A',
    origins: ['https://api.deepseek.com'],
  },
  {
    // The fleet id is `fireworks-ai`; OpenCode's id is `fireworks-ai` and
    // Pi's is `fireworks`.
    service: 'fireworks',
    // Token-priced API: https://fireworks.ai/pricing
    chargeBasis: 'metered_api',
    // Automatic prefix caching: https://docs.fireworks.ai/guides/prompt-caching
    billing: {
      ...openAIUsage,
      cacheRead: [
        'perf_metrics.cached-prompt-tokens',
        ...openAIUsage.cacheRead,
      ],
      implicitCache: true,
    },
    // Its Anthropic-compatible API is documented with the Anthropic SDK's
    // `apiKey`, which that SDK sends as `x-api-key`, and counts usage as
    // Anthropic does: `input_tokens` excludes cached tokens.
    // https://docs.fireworks.ai/tools-sdks/anthropic-compatibility
    replyBilling: { messages: anthropicUsage },
    placements: ['bearer', 'x-api-key'],
    ids: ['fireworks-ai'],
    hosts: {
      opencode1: 'fireworks-ai',
      opencode2: 'fireworks-ai',
      pi: 'fireworks',
    },
    class: 'A',
    // The US-routed models are served only from the second host.
    origins: ['https://api.fireworks.ai', 'https://us.api.fireworks.ai'],
  },
  {
    service: 'inception',
    // Token-priced API: https://www.inceptionlabs.ai/pricing
    chargeBasis: 'metered_api',
    billing: {
      ...openAIUsage,
      cacheRead: ['usage.cached_input_tokens', ...openAIUsage.cacheRead],
      reasoning: ['usage.reasoning_tokens', ...openAIUsage.reasoning],
    },
    ids: ['inception'],
    hosts: { opencode1: 'inception', opencode2: 'inception' },
    class: 'A',
    origins: ['https://api.inceptionlabs.ai'],
  },
  {
    // OpenCode's catalog uses the fleet's global-plan id; Pi calls the same
    // service `kimi-coding`. Both documented regional API origins are exact.
    service: 'kimi-coding',
    // Coding membership key: https://www.kimi.com/code/docs/en/
    chargeBasis: 'subscription_included',
    // Chat caching semantics are assumed for Code: https://platform.kimi.ai/docs/guide/context-caching
    billing: {
      ...openAIUsage,
      cacheWrite: ['usage.prompt_tokens_details.cache_write_tokens'],
      implicitCache: true,
    },
    ids: ['kimi-code-plan-global'],
    hosts: {
      opencode1: 'kimi-code-plan-global',
      opencode2: 'kimi-code-plan-global',
      pi: 'kimi-coding',
    },
    class: 'A',
    origins: ['https://api.kimi.com', 'https://api.kimi.ai'],
  },
  {
    // OpenCode 1 sends x-api-key; Pi does not register this provider.
    service: 'minimax-coding-plan',
    // Coding-plan key: https://platform.minimax.io/docs/coding-plan/intro
    chargeBasis: 'subscription_included',
    // Automatic repeated-context caching: https://platform.minimax.io/docs/api-reference/text-prompt-caching.md
    billing: { ...openAIUsage, implicitCache: true },
    ids: ['minimax-coding-plan'],
    hosts: { opencode2: 'minimax-coding-plan' },
    class: 'A',
    origins: ['https://api.minimax.io'],
  },
  {
    service: 'ollama-cloud',
    // The same key spans plan credits and PayGo: https://ollama.com/pricing
    billing: { ...openAIUsage },
    ids: ['ollama-cloud'],
    hosts: { opencode1: 'ollama-cloud', opencode2: 'ollama-cloud' },
    class: 'A',
    origins: ['https://ollama.com'],
  },
  {
    service: 'openrouter',
    // Credit-funded API: https://openrouter.ai/pricing
    chargeBasis: 'metered_api',
    billing: {
      ...openAIUsage,
      cacheWrite: ['usage.prompt_tokens_details.cache_write_tokens'],
    },
    ids: ['openrouter'],
    hosts: {
      opencode1: 'openrouter',
      opencode2: 'openrouter',
      pi: 'openrouter',
    },
    class: 'A',
    origins: ['https://openrouter.ai'],
  },
  {
    // The account id is part of the base URL,
    // `https://api.cloudflare.com/client/v4/accounts/<account id>/ai/v1`, so
    // every request gets the account id of the vault receipt that serves it.
    service: 'cloudflare-workers-ai',
    // Usage-priced API with a free daily allocation: https://developers.cloudflare.com/workers-ai/platform/pricing/
    chargeBasis: 'metered_api',
    // Prefix caching is on by default for select models: https://developers.cloudflare.com/workers-ai/features/prompt-caching/
    billing: { ...openAIUsage, implicitCache: true },
    ids: ['cloudflare-workers-ai'],
    hosts: {
      opencode1: 'cloudflare-workers-ai',
      opencode2: 'cloudflare-workers-ai',
      pi: 'cloudflare-workers-ai',
    },
    class: 'B',
    origins: ['https://api.cloudflare.com'],
    accountPath: ['client', 'v4', 'accounts'],
  },
  {
    service: 'synthetic',
    // A key spans subscription credits and usage-based top-ups: https://synthetic.new/pricing
    billing: { ...openAIUsage },
    ids: ['synthetic'],
    hosts: { opencode1: 'synthetic', opencode2: 'synthetic' },
    class: 'A',
    origins: ['https://api.synthetic.new'],
  },
  {
    // OpenCode only: Pi registers `typesafe` with its `typesafe-system-one`
    // api, which does not take a caller fetch, so the plugin's fetch never
    // sees a typesafe request there.
    service: 'typesafe',
    // Input is billable API usage: https://docs.typesafe.ai/api/system-one.md
    chargeBasis: 'metered_api',
    billing: {
      input: ['usage.input_tokens'],
      output: ['usage.output_tokens'],
      promptIncludesCache: false,
    },
    ids: ['typesafe'],
    hosts: { opencode1: 'typesafe', opencode2: 'typesafe' },
    class: 'A',
    origins: ['https://api.typesafe.ai'],
  },
  {
    // An OAuth row: the vault serves a minted inference key with an expiry,
    // which custody requires of every OAuth read (docs/providers.md, "Meta").
    service: 'meta',
    // Token-priced Model API (not Muse Code): https://dev.meta.ai/docs/pricing-rate-limits
    chargeBasis: 'metered_api',
    // Automatic prefix caching: https://dev.meta.ai/docs/prompt-caching
    billing: { ...openAIUsage, implicitCache: true },
    ids: ['meta'],
    hosts: { opencode1: 'meta', opencode2: 'meta', pi: 'meta' },
    class: 'A',
    origins: ['https://api.meta.ai'],
  },
  {
    // OpenCode 1 and Pi send xAI requests over HTTP through the plugin's
    // fetch. OpenCode 2's built-in xAI plugin opens a WebSocket by default,
    // so there the key also goes into the handshake to `wss://api.x.ai`
    // (docs/providers.md, "xAI on OpenCode 2"); the HTTP fallback the host
    // takes after a failed handshake is served like any other request.
    service: 'xai',
    // Token-priced API: https://docs.x.ai/docs/models
    chargeBasis: 'metered_api',
    // Automatic matching-prefix cache: https://docs.x.ai/developers/advanced-api-usage/prompt-caching
    billing: { ...openAIUsage, implicitCache: true },
    ids: ['xai'],
    hosts: { opencode1: 'xai', opencode2: 'xai', pi: 'xai' },
    class: 'A',
    origins: ['https://api.x.ai'],
    handshakeOrigins: ['wss://api.x.ai'],
  },
  {
    // docs/providers.md, "OpenCode Go and OpenCode Zen". No `chargeBasis`: one
    // key spans plan allowance and optional PayGo Extra Usage
    // (https://opencode.ai/docs/go/).
    ...opencodeService,
    service: 'opencode-go',
    ids: ['opencode-go'],
    hosts: {
      opencode1: 'opencode-go',
      opencode2: 'opencode-go',
      pi: 'opencode-go',
    },
  },
  {
    // OpenCode Zen, provider id `opencode`. Not on OpenCode 2, where the
    // built-in Console plugin reads the stored `opencode` credential outside
    // the request hooks (design section 5.2, class D).
    ...opencodeService,
    service: 'opencode-zen',
    // Prepaid token-priced key: https://opencode.ai/docs/zen/
    chargeBasis: 'metered_api',
    ids: ['opencode'],
    hosts: { opencode1: 'opencode', pi: 'opencode' },
  },
  {
    // Google's Gemini API with an AI Studio key (vault row `apikey:google`).
    // No host catalog has this id: the plugin adds it next to the host's own
    // `google` provider, which antigravity-auth keeps. The key goes only in
    // `x-goog-api-key`, never in `?key=` (docs/providers.md, "Google").
    service: 'google-platform',
    // Pay-as-you-go API key: https://ai.google.dev/gemini-api/docs/billing
    chargeBasis: 'metered_api',
    billing: googleUsage,
    ids: ['google'],
    hosts: {
      opencode1: 'google-platform',
      opencode2: 'google-platform',
      pi: 'google-platform',
    },
    class: 'A',
    origins: ['https://generativelanguage.googleapis.com'],
    placement: 'x-goog-api-key',
    mirror: {
      provider: 'google',
      name: 'Google Platform',
      baseURL: 'https://generativelanguage.googleapis.com/v1beta',
      piApi: 'google-generative-ai',
      // antigravity-auth's own models, and the Deep Research agents, which
      // models.dev (https://models.opencode.ai/experimental/v2.0/api.json,
      // `$.google.models`) offers only through the Interactions API.
      skipPrefixes: ['antigravity-', 'deep-research-'],
    },
  },
  {
    service: 'openai-platform',
    ids: ['openai-platform'],
    hosts: { opencode2: 'openai-platform', pi: 'openai-platform' },
    exactApiKeyRow: true,
    class: 'A',
    origins: ['https://api.openai.com'],
    handshakeOrigins: ['wss://api.openai.com'],
    chargeBasis: 'metered_api',
    billing: {
      input: ['usage.input_tokens'],
      output: ['usage.output_tokens'],
      cacheRead: ['usage.input_tokens_details.cached_tokens'],
      reasoning: ['usage.output_tokens_details.reasoning_tokens'],
      promptIncludesCache: true,
      reasoningIncludedInOutput: true,
      implicitCache: true,
    },
    mirror: {
      provider: 'openai',
      name: 'OpenAI Platform',
      baseURL: 'https://api.openai.com/v1',
      piApi: 'openai-responses',
    },
  },
  {
    service: 'anthropic-platform',
    ids: ['anthropic-platform'],
    hosts: { opencode2: 'anthropic-platform', pi: 'anthropic-platform' },
    exactApiKeyRow: true,
    class: 'A',
    origins: ['https://api.anthropic.com'],
    placement: 'x-api-key',
    chargeBasis: 'metered_api',
    billing: anthropicUsage,
    mirror: {
      provider: 'anthropic',
      name: 'Anthropic Platform',
      baseURL: 'https://api.anthropic.com/v1',
      piApi: 'anthropic-messages',
      piBaseURL: 'https://api.anthropic.com',
    },
  },
]
export const reservedProviders = [
  'openai',
  'openai-codex',
  'anthropic',
] as const
// Fleet ids a dedicated plugin keeps unless the row is an API key:
// antigravity-auth owns Google logins, and claustrum-auth serves Google's API
// key as `google-platform`.
export const reservedUnlessApiKey = ['google'] as const

// The provider name routing asks and reports use for a host provider id.
// `google-platform` exists only on the hosts; fleet routing and billing know
// the service as `google`, with the plain model id.
export function routingProviderName(provider: string): string {
  return provider === 'google-platform' ? 'google' : provider
}
export const refusalCodes = [
  'no-auth-method',
  'unmapped',
  'reserved-provider',
  'unsupported-provider',
  'mixed-services',
  'not-on-this-host',
  'unknown-to-host',
  'integration-mismatch',
] as const
export type RefusalCode = (typeof refusalCodes)[number]

export function classifyRow(
  row: VaultRowFacts,
  facts: HostFacts,
  table: readonly ProviderEntry[] = supportedProviders,
): ReturnType<ClassifyingClaustrumFamily<RefusalCode>['classify']> {
  const refused = (code: RefusalCode) => ({ kind: 'refused' as const, code })
  if (!row.authMethod) return refused('no-auth-method')
  if (!row.providerIds) return refused('unmapped')
  if (
    row.authMethod === 'chatgpt' ||
    row.authMethod === 'antigravity' ||
    (row.authMethod === 'oauth' && row.refreshAdapter === 'anthropic')
  )
    return { kind: 'not-mine' }
  const entry = row.providerIds.length
    ? entryForFleetIds(row.providerIds, row.authMethod, table)
    : table.find((candidate) =>
        candidate.credentialIds?.includes(row.credentialId),
      )
  if (!entry) return refused('unmapped')
  if (typeof entry === 'string') return refused(entry)
  if (entry.exactApiKeyRow) {
    if (row.providerIds.length !== 1) return refused('mixed-services')
    if (
      !row.categories?.includes('llm-provider') ||
      row.authMethod !== 'apikey' ||
      row.refreshAdapter !== undefined
    )
      return refused('unsupported-provider')
  }
  // The row names the service by fleet id; the host serves it under its own.
  const provider = entry.hosts[facts.host]
  if (!provider) return refused('not-on-this-host')
  if (!facts.catalog.includes(provider)) return refused('unknown-to-host')
  if (facts.host === 'opencode2' && facts.integrations?.[provider] !== provider)
    return refused('integration-mismatch')
  return { kind: 'mine', member: provider }
}

// The one entry every fleet id of a row belongs to, or the refusal that stops
// it. Ids of two services, or a known id beside an unknown one, would make a
// 401 ambiguous (design section 4.3), so they are refused, not split.
function entryForFleetIds(
  providerIds: readonly string[],
  authMethod: string,
  table: readonly ProviderEntry[],
): ProviderEntry | RefusalCode {
  if (
    providerIds.some(
      (id) =>
        reservedProviders.some((r) => r === id) ||
        (authMethod !== 'apikey' && reservedUnlessApiKey.some((r) => r === id)),
    )
  )
    return 'reserved-provider'
  const entries = providerIds.map((id) =>
    table.find((entry) => entry.ids.includes(id)),
  )
  const entry = entries.find((value) => value !== undefined)
  if (!entry) return 'unsupported-provider'
  if (entries.some((value) => value !== entry)) return 'mixed-services'
  return entry
}

export function classifyingFamily(
  facts: HostFacts,
  table: readonly ProviderEntry[] = supportedProviders,
): ClassifyingClaustrumFamily<RefusalCode> {
  return {
    category: 'llm-provider',
    refusalCodes,
    classify: (row) => classifyRow(row, facts, table),
  }
}

export function listedProviders(
  facts: HostFacts,
  table: readonly ProviderEntry[] = supportedProviders,
) {
  return table.filter((entry) => {
    const id = entry.hosts[facts.host]
    return (
      id &&
      !reservedProviders.some((r) => r === id) &&
      facts.catalog.includes(id) &&
      (facts.host !== 'opencode2' || facts.integrations?.[id] === id)
    )
  })
}
