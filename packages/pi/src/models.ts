import type { ProviderEntry } from '@cortexkit/claustrum-auth-core'
import type { Api, Model } from '@earendil-works/pi-ai'
import type { ProviderModelConfig } from '@earendil-works/pi-coding-agent'

// pi-ai builds both clients with the resolved key as an Authorization bearer
// and hands every request to the caller's fetch. Models of any other api send
// their key elsewhere and are never served, except below.
export const bearerApis = ['openai-completions', 'openai-responses'] as const
export type BearerApi = (typeof bearerApis)[number]
// pi-ai's Gemini api hands the key to @google/genai, which sends it in
// `x-goog-api-key` through the caller's fetch. Only an entry whose placement
// is that header (google-platform) is served with it.
export const googleApi = 'google-generative-ai'
export type ServedApi = BearerApi | typeof googleApi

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

// The models of a provider Pi has no catalog entry for (google-platform):
// the models of Pi's own provider it mirrors on Google's api, minus the
// skipped ids, under the entry's host id and base URL. Limits, costs and
// modalities stay as Pi's catalog has them.
export function mirroredModels(
  entry: ProviderEntry,
  models: readonly Model<Api>[],
): Model<Api>[] {
  const provider = entry.hosts.pi
  const mirror = entry.mirror
  if (!provider || !mirror || entry.placement !== 'x-goog-api-key') return []
  const skip = mirror.skipPrefixes ?? []
  return models
    .filter(
      (model) =>
        model.provider === mirror.provider &&
        model.api === googleApi &&
        !skip.some((prefix) => model.id.startsWith(prefix)),
    )
    .map((model) => ({ ...model, provider, baseUrl: mirror.baseURL }))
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
