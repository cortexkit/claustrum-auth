import { expect, test } from 'bun:test'
import {
  type ProviderEntry,
  supportedProviders,
} from '../../core/test-entry.ts'
import { mirroredModels } from '../src/v1/mirror.ts'
import { addMirror } from '../src/v2/mirror.ts'

const google = supportedProviders.find(
  (entry) => entry.service === 'google-platform',
) as ProviderEntry
const base = 'https://generativelanguage.googleapis.com/v1beta'
const gemini = '@ai-sdk/google'

test('OpenCode 1 mirrors the native-driver Google models in config form, minus skipped ids', () => {
  const model = (id: string, npm = gemini) => ({
    id,
    name: `Name ${id}`,
    family: 'gemini',
    release_date: '2026-01-01',
    status: 'active',
    api: { id, npm, url: base },
    capabilities: {
      temperature: true,
      reasoning: true,
      attachment: true,
      toolcall: true,
      input: { text: true, image: true, pdf: true },
      output: { text: true },
      interleaved: false,
    },
    cost: { input: 1, output: 2, cache: { read: 0.5, write: 0 } },
    limit: { context: 1000, output: 100 },
    options: {},
    headers: {},
  })
  const mirrored = mirroredModels(google, {
    'gemini-a': model('gemini-a'),
    'gemini-b': model('gemini-b'),
    'antigravity-gemini-a': model('antigravity-gemini-a'),
    'deep-research-x': model('deep-research-x'),
    'other-driver': model('other-driver', '@ai-sdk/openai-compatible'),
  })
  expect(mirrored.npm).toBe(gemini)
  expect(Object.keys(mirrored.models)).toEqual(['gemini-a', 'gemini-b'])
  expect(mirrored.models['gemini-a']).toEqual({
    name: 'Name gemini-a',
    family: 'gemini',
    release_date: '2026-01-01',
    status: 'active',
    temperature: true,
    reasoning: true,
    attachment: true,
    tool_call: true,
    modalities: { input: ['text', 'image', 'pdf'], output: ['text'] },
    cost: { input: 1, output: 2, cache_read: 0.5, cache_write: 0 },
    limit: { context: 1000, output: 100 },
  })
  expect(mirroredModels(google, {})).toEqual({ models: {} })
})

test('OpenCode 2 adds google-platform pinned to the generateContent package with its own integration', () => {
  const pkg = '@opencode/ai/providers/google'
  const interactions = `${pkg}/interactions`
  const model = (id: string, extra: Record<string, unknown> = {}) => ({
    id,
    modelID: id,
    providerID: 'google',
    name: id,
    ...extra,
  })
  const source = {
    provider: {
      id: 'google',
      name: 'Google',
      activation: 'auto',
      package: interactions,
      canonical: 'google',
      experimental: { identity: 'someone' },
      settings: { baseURL: base, timeout: 5 },
    },
    models: new Map(
      [
        model('gemini-a'),
        model('gemini-b', { package: pkg }),
        model('gemini-c', { settings: { baseURL: 'https://elsewhere' } }),
        model('antigravity-x'),
        model('deep-research-y'),
        model('imagen', { package: `${pkg}/images` }),
      ].map((value) => [value.id, value]),
    ),
  }
  const added: { info: Record<string, unknown>; models: unknown[] }[] = []
  const editor = {
    get: (id: string) => (id === 'google' ? source : undefined),
    add: (input: { info: unknown; models: readonly unknown[] }) => {
      added.push({
        info: input.info as Record<string, unknown>,
        models: [...input.models],
      })
    },
  }
  expect(addMirror(editor as never, google)).toBe(true)
  expect(added).toHaveLength(1)
  expect(added[0]?.info).toEqual({
    id: 'google-platform',
    integrationID: 'google-platform',
    name: 'Google Platform',
    activation: 'auto',
    package: pkg,
    settings: { baseURL: base, timeout: 5 },
  })
  expect(added[0]?.models).toEqual([
    model('gemini-a', { providerID: 'google-platform', package: pkg }),
    model('gemini-b', { providerID: 'google-platform', package: pkg }),
    model('gemini-c', {
      providerID: 'google-platform',
      package: pkg,
      settings: { baseURL: base },
    }),
  ])
  // Nothing is added twice, nor without the mirrored provider.
  const taken = { ...editor, get: () => source }
  expect(addMirror(taken as never, google)).toBe(false)
  expect(addMirror({ ...editor, get: () => undefined } as never, google)).toBe(
    false,
  )
})
