import { expect, test } from 'bun:test'
import { platformModels } from '../../core/test/platform-wire.ts'
import {
  type ProviderEntry,
  supportedProviders,
} from '../../core/test-entry.ts'
import { mirroredModels } from '../src/models.ts'

const google = supportedProviders.find(
  (entry) => entry.service === 'google-platform',
) as ProviderEntry

test('Pi mirrors its own Google models on google-generative-ai under google-platform', () => {
  const model = (
    id: string,
    provider = 'google',
    api = 'google-generative-ai',
  ) => ({ id, provider, api, baseUrl: 'https://proxy.invalid' }) as never
  expect(
    mirroredModels(google, [
      model('gemini-a'),
      model('antigravity-a'),
      model('deep-research-a'),
      model('gemini-b', 'google', 'openai-completions'),
      model('gemini-c', 'openrouter'),
    ]),
  ).toEqual([
    {
      id: 'gemini-a',
      provider: 'google-platform',
      api: 'google-generative-ai',
      baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
    },
  ] as never)
  // A bearer entry is never mirrored onto Google's api.
  const bearer = { ...google, placement: undefined }
  expect(mirroredModels(bearer, [model('gemini-a')])).toEqual([])
})

test.each(platformModels)(
  'Pi mirrors $provider only on its native key API',
  ({ provider, source, model, api }) => {
    const entry = supportedProviders.find(
      (item) => item.service === provider,
    ) as ProviderEntry
    const builtin = {
      id: model,
      provider: source,
      api,
      baseUrl: 'https://proxy.invalid',
      input: ['text', 'image'],
      contextWindow: 12345,
    }
    expect(
      mirroredModels(entry, [
        builtin,
        { ...builtin, id: 'alternate-driver', api: 'openai-completions' },
        { ...builtin, id: 'other-provider', provider: 'unrelated' },
      ] as never),
    ).toEqual([
      {
        ...builtin,
        provider,
        baseUrl:
          source === 'openai'
            ? 'https://api.openai.com/v1'
            : 'https://api.anthropic.com',
      },
    ] as never)
  },
)
