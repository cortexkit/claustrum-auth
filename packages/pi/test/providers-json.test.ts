// `dist/providers.json` tells another program what this plugin serves, so each
// member is checked against the code that decides it at run time, not against
// the generator's own reading of the table.
import { expect, test } from 'bun:test'
import { checkOrigin } from '../../core/src/placement.ts'
import {
  classifyRow,
  type Host,
  publishedFacts,
  supportedProviders,
} from '../../core/test-entry.ts'
import { publishedProviders } from '../providers-json.ts'

const hosts: Host[] = ['opencode1', 'opencode2', 'pi']
const file = publishedProviders('1.2.3')
const published = (service: string) => {
  const entry = file.providers.find((item) => item.service === service)
  if (!entry) throw new Error(`${service} is not published`)
  return entry
}

test('providers.json lists every supported provider in table order', () => {
  expect(file.schema).toBe('claustrum-auth-providers/v1')
  expect(file.version).toBe('1.2.3')
  expect(file.providers.map((entry) => entry.service)).toEqual(
    supportedProviders.map((entry) => entry.service),
  )
  expect(published('fireworks')).toEqual({
    service: 'fireworks',
    provider_ids: ['fireworks-ai'],
    credential_ids: [],
    api_key_only: false,
    origins: ['https://api.fireworks.ai', 'https://us.api.fireworks.ai'],
    hosts: {
      opencode1: { provider: 'fireworks-ai', models: { refused_packages: [] } },
      opencode2: { provider: 'fireworks-ai', models: { refused_packages: [] } },
      pi: {
        provider: 'fireworks',
        models: {
          api: 'openai-completions',
          apis: ['openai-completions', 'anthropic-messages'],
        },
      },
    },
  })
})

test.each(supportedProviders.map((entry) => [entry.service, entry] as const))(
  '%s is published as the plugin classifies its vault rows on every host',
  (service, entry) => {
    const item = published(service)
    for (const host of hosts) {
      const served = item.hosts[host]
      const classify = (
        authMethod: 'apikey' | 'oauth',
        providerIds: readonly string[],
        credentialId = 'opaque',
      ) =>
        classifyRow(
          {
            credentialId,
            credentialType: authMethod === 'apikey' ? 'api_key' : 'oauth',
            authMethod,
            categories: ['llm-provider'],
            providerIds,
          },
          publishedFacts(host),
        )
      const mine = served && { kind: 'mine', member: served.provider }
      const absent = { kind: 'refused', code: 'not-on-this-host' }
      expect(item.provider_ids.length).toBeGreaterThan(0)
      for (const id of item.provider_ids) {
        expect(classify('apikey', [id])).toEqual((mine ?? absent) as never)
        const login = classify('oauth', [id])
        if (item.api_key_only) expect(login.kind).toBe('refused')
        else expect(login).toEqual((mine ?? absent) as never)
      }
      for (const id of item.credential_ids)
        expect(classify('apikey', [], id)).toEqual((mine ?? absent) as never)
    }
    for (const origin of item.origins)
      expect(() => checkOrigin(new URL('/v1', origin), entry)).not.toThrow()
    expect(item.origins).toHaveLength(entry.origins.length)
  },
)

test('only the providers that need it are API-key-only or name a credential id', () => {
  const services = (
    keep: (entry: (typeof file.providers)[number]) => boolean,
  ) => file.providers.filter(keep).map((entry) => entry.service)
  expect(services((entry) => entry.api_key_only)).toEqual([
    'google-platform',
    'openai-platform',
    'anthropic-platform',
  ])
  expect(
    Object.fromEntries(
      file.providers
        .filter((entry) => entry.credential_ids.length)
        .map((entry) => [entry.service, entry.credential_ids]),
    ),
  ).toEqual({ 'cline-pass': ['apikey:cline-pass'] })
})

test('refused driver packages are published per OpenCode host', () => {
  const refused = (host: 'opencode1' | 'opencode2') =>
    Object.fromEntries(
      file.providers.flatMap((entry) => {
        const served = entry.hosts[host]
        if (!served) return []
        expect(served.models).not.toHaveProperty('api')
        expect(served.models.refused_packages).toBeArray()
        return served.models.refused_packages?.length
          ? [[entry.service, served.models.refused_packages]]
          : []
      }),
    )
  expect(refused('opencode1')).toEqual({})
  expect(refused('opencode2')).toEqual({})
})

test("each Pi provider is published with the api the pinned Pi's catalog gives it", () => {
  expect(
    Object.fromEntries(
      file.providers.flatMap((entry) => {
        if (!entry.hosts.pi) return []
        expect(entry.hosts.pi.models).not.toHaveProperty('refused_packages')
        return [[entry.service, entry.hosts.pi.models.api]]
      }),
    ),
  ).toEqual({
    cerebras: 'openai-completions',
    deepseek: 'openai-completions',
    fireworks: 'openai-completions',
    'kimi-coding': 'openai-completions',
    openrouter: 'openai-completions',
    'cloudflare-workers-ai': 'openai-completions',
    meta: 'openai-responses',
    xai: 'openai-responses',
    'opencode-go': 'openai-completions',
    'opencode-zen': 'openai-responses',
    'google-platform': 'google-generative-ai',
    'openai-platform': 'openai-responses',
    'anthropic-platform': 'anthropic-messages',
  })
})

test('a provider served on several Pi apis publishes them all, with `api` still its most used bearer api', () => {
  const several = file.providers.flatMap((entry) => {
    const models = entry.hosts.pi?.models
    return models?.apis ? [[entry.service, models.api, models.apis]] : []
  })
  expect(several).toEqual([
    [
      'fireworks',
      'openai-completions',
      ['openai-completions', 'anthropic-messages'],
    ],
    [
      'opencode-go',
      'openai-completions',
      [
        'openai-completions',
        'anthropic-messages',
        'openai-responses',
        'google-generative-ai',
      ],
    ],
    [
      'opencode-zen',
      'openai-responses',
      [
        'openai-responses',
        'openai-completions',
        'anthropic-messages',
        'google-generative-ai',
      ],
    ],
  ])
})

test('a provider Pi has no served models for stops the build', () => {
  expect(() =>
    publishedProviders('1.2.3', supportedProviders, () => []),
  ).toThrow('no models the plugin serves')
})

test('mirrored providers name the host provider they copy on every host', () => {
  expect(
    Object.fromEntries(
      file.providers.flatMap((entry) => {
        const models = Object.values(entry.hosts).map(({ models }) => ({
          mirror_of: models.mirror_of,
          skip_prefixes: models.skip_prefixes,
        }))
        for (const other of models) expect(other).toEqual(models[0] as never)
        return models[0]?.mirror_of ? [[entry.service, models[0]]] : []
      }),
    ),
  ).toEqual({
    'google-platform': {
      mirror_of: 'google',
      skip_prefixes: ['antigravity-', 'deep-research-'],
    },
    'openai-platform': { mirror_of: 'openai', skip_prefixes: undefined },
    'anthropic-platform': { mirror_of: 'anthropic', skip_prefixes: undefined },
  })
})
