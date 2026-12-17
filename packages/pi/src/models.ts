import type { ProviderEntry } from '@cortexkit/claustrum-auth-core'
import type { Api, Model } from '@earendil-works/pi-ai'
import type { ProviderModelConfig } from '@earendil-works/pi-coding-agent'

// pi-ai builds both clients with the resolved key as an Authorization bearer
// and hands every request to the caller's fetch. Models of any other api send
// their key elsewhere and are never served, except below.
export const bearerApis = ['openai-completions', 'openai-responses'] as const
export type BearerApi = (typeof bearerApis)[number]
type MirrorApi = NonNullable<ProviderEntry['mirror']>['piApi']
export type ServedApi = BearerApi | MirrorApi

const mirrorPlacement = {
  'google-generative-ai': 'x-goog-api-key',
  'openai-responses': 'bearer',
  'anthropic-messages': 'x-api-key',
} as const

// A Pi registration serves one api. Pick the one most of the provider's models
// use, preferring chat completions on a tie, so the registration is stable.
export function bearerApi(
  models: readonly Model<Api>[],
): BearerApi | undefined {
  let best: BearerApi | undefined
  let bestCount = 0
  for (const api of bearerApis) {
    const count = models.filter((model) => model.api === api).length
    if (count > bestCount) {
      best = api
      bestCount = count
    }
  }
  return best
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
    (entry.placement ?? 'bearer') !== mirrorPlacement[mirror.piApi]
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
// model of the served api exactly as Pi composed it (built-in catalog plus
// models.json), and leaves out the rest, which would otherwise reach their
// built-in stream with the placeholder as their key.
export function ownedModels(
  models: readonly Model<Api>[],
  api: ServedApi,
): ProviderModelConfig[] {
  return models
    .filter((model) => model.api === api)
    .map(({ provider: _provider, ...model }) => model as ProviderModelConfig)
}
