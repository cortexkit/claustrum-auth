import type { Placement, ProviderEntry } from '@cortexkit/claustrum-auth-core'
import type { Api, Model } from '@earendil-works/pi-ai'
import type { ProviderModelConfig } from '@earendil-works/pi-coding-agent'

// The apis whose requests go through the caller's fetch, and the header pi-ai
// puts the resolved key in for each. Models of any other api are never served.
const apiPlacement = {
  'openai-completions': 'bearer',
  'openai-responses': 'bearer',
  'anthropic-messages': 'x-api-key',
  'google-generative-ai': 'x-goog-api-key',
} as const satisfies Record<string, Placement>
export type ServedApi = keyof typeof apiPlacement
const allApis = Object.keys(apiPlacement) as ServedApi[]
const bearerApis = ['openai-completions', 'openai-responses'] as const
export type BearerApi = (typeof bearerApis)[number]

// Pick the bearer api most of the provider's models use, preferring chat
// completions on a tie, so the registration is stable.
export function bearerApi(
  models: readonly Model<Api>[],
): BearerApi | undefined {
  let best: BearerApi | undefined
  let bestCount = 0
  for (const api of bearerApis) {
    const count = countOf(models, api)
    if (count > bestCount) {
      best = api
      bestCount = count
    }
  }
  return best
}

const countOf = (models: readonly Model<Api>[], api: Api) =>
  models.filter((model) => model.api === api).length

/**
 * The apis the plugin serves for a provider, the main one first. A provider
 * with one key header gets one api, because Pi's provider settings take only
 * one. A service that takes the key in several headers gets every api that
 * sends it in one of them, the most used first after the main one. The main one
 * is the bearer api most of its models use, even when more models use another
 * api. While the vault does not own the provider, only requests on the main api
 * go through the plugin, unless the model list's trust is checked: then
 * requests on every api do.
 */
export function servedApis(
  entry: ProviderEntry | undefined,
  models: readonly Model<Api>[],
): readonly ServedApi[] {
  if (entry?.mirror) return [entry.mirror.piApi]
  const api = bearerApi(models)
  if (!entry?.placements) return api ? [api] : []
  const { placements } = entry
  const rank = (item: ServedApi) =>
    item === api ? Number.POSITIVE_INFINITY : countOf(models, item)
  return allApis
    .filter(
      (api) => placements.includes(apiPlacement[api]) && countOf(models, api),
    )
    .sort((a, b) => rank(b) - rank(a))
}

// Copy the built-in models whose API uses the entry's key placement. Limits,
// costs and modalities stay as Pi's catalog has them.
export function mirroredModels(
  entry: ProviderEntry,
  models: readonly Model<Api>[],
): Model<Api>[] {
  const provider = entry.hosts.pi
  const mirror = entry.mirror
  if (
    !provider ||
    !mirror ||
    (entry.placement ?? 'bearer') !== apiPlacement[mirror.piApi]
  )
    return []
  const skip = mirror.skipPrefixes ?? []
  return models
    .filter(
      (model) =>
        model.provider === mirror.provider &&
        model.api === mirror.piApi &&
        !skip.some((prefix) => model.id.startsWith(prefix)),
    )
    .map((model) => ({
      ...model,
      provider,
      baseUrl: mirror.piBaseURL ?? mirror.baseURL,
    }))
}

// The owned registration replaces the provider's model list. It keeps every
// model of the served apis exactly as Pi composed it (built-in catalog plus
// models.json), and leaves out the rest, which would otherwise reach their
// built-in stream with the placeholder as their key.
export function ownedModels(
  models: readonly Model<Api>[],
  apis: readonly Api[],
): ProviderModelConfig[] {
  return models
    .filter((model) => apis.includes(model.api))
    .map(({ provider: _provider, ...model }) => model as ProviderModelConfig)
}
