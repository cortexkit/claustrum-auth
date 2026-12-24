import { expect, test } from 'bun:test'
import {
  ClaustrumScopedCustody,
  type VaultRowFacts,
} from '@cortexkit/common-auth/claustrum'
import {
  catalogEntries,
  classifyingFamily,
  classifyRow,
  createFetch,
  fixtureEntries,
  type Host,
  type HostFacts,
  reservedProviders,
  supportedProviders,
  vaultMenuText,
} from '../test-entry.ts'
import { bearer, harness, liveHarness, placeholder, row } from './fakes.ts'
import { withTestTiming } from './phase-timing.ts'
import { realVaultRows } from './vault-rows.ts'

const hosts: Host[] = ['opencode1', 'opencode2', 'pi']
function facts(host: Host): HostFacts {
  const catalog = catalogEntries.flatMap((entry) =>
    entry.hosts[host] ? [entry.hosts[host] as string] : [],
  )
  return {
    host,
    catalog,
    integrations: Object.fromEntries(catalog.map((id) => [id, id])),
  }
}
function fact(
  providerIds: string[],
  extra: Partial<VaultRowFacts> = {},
): VaultRowFacts {
  return {
    credentialId: 'opaque-id',
    credentialType: 'api_key',
    categories: ['llm-provider'],
    authMethod: 'apikey',
    providerIds,
    ...extra,
  }
}

test('34 inventory rows classify per host without parsing credential ids', () => {
  const rows: {
    value: VaultRowFacts
    expected: (host: Host) => ReturnType<typeof classifyRow>
  }[] = []
  for (const [count, method, adapter] of [
    [5, 'oauth', 'anthropic'],
    [3, 'chatgpt', undefined],
    [1, 'antigravity', undefined],
  ] as const) {
    for (let i = 0; i < count; i++)
      rows.push({
        value: fact(['reserved-or-irrelevant'], {
          credentialType: 'oauth',
          authMethod: method,
          refreshAdapter: adapter,
        }),
        expected: () => ({ kind: 'not-mine' }),
      })
  }
  for (const [count, id] of [[2, 'openai']] as const) {
    for (let i = 0; i < count; i++)
      rows.push({
        value: fact([id]),
        expected: () => ({ kind: 'refused', code: 'reserved-provider' }),
      })
  }
  for (let i = 0; i < 4; i++)
    rows.push({
      value: fact(['anthropic-platform']),
      expected: (host) =>
        host === 'opencode1'
          ? { kind: 'refused', code: 'not-on-this-host' }
          : { kind: 'mine', member: 'anthropic-platform' },
    })
  // A Google row that is not an API key stays with its dedicated plugin;
  // Google's API key is served as google-platform (tested below).
  rows.push({
    value: fact(['google'], { authMethod: 'oauth' }),
    expected: () => ({ kind: 'refused', code: 'reserved-provider' }),
  })
  for (const _ of ['muse', 'cursor'])
    rows.push({
      value: fact([]),
      expected: () => ({ kind: 'refused', code: 'unmapped' }),
    })
  for (const id of [
    'meta',
    'xai',
    'cerebras',
    'cline-pass',
    'deepseek',
    'fireworks-ai',
    'inception',
    'kimi-code-plan-global',
    'minimax-coding-plan',
    'ollama-cloud',
    'openrouter',
    'synthetic',
    'typesafe',
    'cloudflare-workers-ai',
    'opencode-go',
    'opencode',
  ]) {
    rows.push({
      value: fact([id]),
      expected: (host) => {
        if (
          (host !== 'opencode2' && id === 'minimax-coding-plan') ||
          (host === 'opencode2' && id === 'opencode') ||
          (host === 'pi' &&
            [
              'cline-pass',
              'inception',
              'ollama-cloud',
              'synthetic',
              'typesafe',
            ].includes(id))
        )
          return { kind: 'refused', code: 'not-on-this-host' }
        // Rows carry fleet ids; two services have other ids on the hosts.
        const member =
          host === 'pi'
            ? {
                'fireworks-ai': 'fireworks',
                'kimi-code-plan-global': 'kimi-coding',
              }[id]
            : { 'kimi-code-plan-global': 'kimi-code-plan-global' }[id]
        return { kind: 'mine', member: member ?? id }
      },
    })
  }
  expect(rows).toHaveLength(34)
  for (const host of hosts)
    for (const item of rows)
      expect(classifyRow(item.value, facts(host), catalogEntries)).toEqual(
        item.expected(host),
      )
  expect(
    catalogEntries.find((entry) => entry.service === 'cloudflare-workers-ai')
      ?.class,
  ).toBe('B')
})

// Vault rows name services by fleet id (the ids fleet routing and pricing
// use), and the vault owner never retags a row for the plugin. The plugin maps
// each fleet id to the running host's id, and refuses an id it has no mapping
// for instead of guessing.
test('classification maps fleet ids to each host id and refuses host ids and unknown fleet ids', () => {
  const run = (ids: string[], host: Host) =>
    classifyRow(fact(ids), facts(host), catalogEntries)
  for (const host of hosts) {
    expect(run(['fireworks-ai'], host)).toEqual({
      kind: 'mine',
      member: host === 'pi' ? 'fireworks' : 'fireworks-ai',
    })
    expect(run(['kimi-code-plan-global'], host)).toEqual({
      kind: 'mine',
      member: host === 'pi' ? 'kimi-coding' : 'kimi-code-plan-global',
    })
    // Pi-only ids and the retired OpenCode Kimi id are not fleet ids.
    for (const hostId of ['fireworks', 'kimi-for-coding', 'kimi-coding'])
      expect(run([hostId], host)).toEqual({
        kind: 'refused',
        code: 'unsupported-provider',
      })
    expect(run(['a-fleet-id-the-table-lacks'], host)).toEqual({
      kind: 'refused',
      code: 'unsupported-provider',
    })
  }
  expect(run(['fireworks-ai', 'new-alias'], 'pi')).toEqual({
    kind: 'refused',
    code: 'mixed-services',
  })
  expect(run(['opencode', 'opencode-go'], 'pi')).toEqual({
    kind: 'refused',
    code: 'mixed-services',
  })
})

test('classification gates are ordered and refusal codes are closed', () => {
  const run = (value: VaultRowFacts, changes: Partial<HostFacts> = {}) =>
    classifyRow(value, { ...facts('opencode2'), ...changes }, catalogEntries)
  expect(run(fact([], { providerIds: undefined }))).toEqual({
    kind: 'refused',
    code: 'unmapped',
  })
  expect(run(fact(['unknown']))).toEqual({
    kind: 'refused',
    code: 'unsupported-provider',
  })
  expect(run(fact(['meta']), { catalog: [] })).toEqual({
    kind: 'refused',
    code: 'unknown-to-host',
  })
  expect(run(fact(['meta']), { integrations: { meta: 'different' } })).toEqual({
    kind: 'refused',
    code: 'integration-mismatch',
  })
})

test('paid OpenAI and Anthropic require exact API-key rows on OpenCode 2 and Pi', () => {
  for (const id of ['openai-platform', 'anthropic-platform']) {
    for (const host of hosts) {
      const run = (ids = [id], extra: Partial<VaultRowFacts> = {}) =>
        classifyRow(fact(ids, extra), facts(host))
      expect(run()).toEqual(
        host === 'opencode1'
          ? { kind: 'refused', code: 'not-on-this-host' }
          : { kind: 'mine', member: id },
      )
      expect(run([id, id]).kind).toBe('refused')
      expect(run([id, 'meta']).kind).toBe('refused')
      expect(run([id], { authMethod: 'oauth' }).kind).toBe('refused')
      expect(run([id], { refreshAdapter: 'anthropic' }).kind).toBe('refused')
      expect(run([id], { categories: ['other'] }).kind).not.toBe('mine')
    }
  }
})

test('authMethod determines custody type regardless of credential id, type hint or refresher', async () => {
  for (const hint of ['apikey', 'oauth', 'unknown']) {
    const h = await harness([
      row('oauth:actually-a-key', { credentialType: hint }),
      row('apikey:actually-oauth', {
        credentialType: hint,
        authMethod: 'oauth',
        refreshAdapter: 'fixture-a',
      }),
      row('missing-method', {
        credentialType: hint,
        authMethod: undefined,
        refreshAdapter: 'fixture-a',
      }),
      row('anthropic-login', {
        credentialType: hint,
        authMethod: 'oauth',
        refreshAdapter: 'anthropic',
      }),
    ])
    expect(h.consumer.routingRows()).toHaveLength(2)
    const roster = h.consumer.snapshot()?.rows ?? []
    expect(roster.map((row) => row.credentialId).sort()).toEqual([
      'apikey:actually-oauth',
      'oauth:actually-a-key',
    ])
    // authMethod, not the id or its type hint, decides the served type.
    for (const row of roster) {
      expect(await h.consumer.authorize(row.routeId)).toMatchObject({
        credentialType:
          row.credentialId === 'apikey:actually-oauth' ? 'oauth' : 'api_key',
        accessToken: h.secretOf(row.credentialId),
      })
    }
    expect(h.hub.refusals()).toMatchObject({
      notMine: 1,
      refused: [
        { credentialId: 'missing-method', code: 'unknown-auth-method' },
      ],
    })
  }
})

test('reserved matrix never admits reserved providers alone or beside others', () => {
  for (const host of hosts)
    for (const reserved of reservedProviders) {
      for (const ids of [[reserved], ['meta', reserved]])
        expect(classifyRow(fact(ids), facts(host), catalogEntries)).toEqual({
          kind: 'refused',
          code: 'reserved-provider',
        })
    }
  for (const entry of [
    ...supportedProviders,
    ...fixtureEntries,
    ...catalogEntries,
  ])
    for (const id of [...entry.ids, ...Object.values(entry.hosts)])
      expect(reservedProviders as readonly string[]).not.toContain(id)
  expect(supportedProviders.map((entry) => entry.service)).toEqual([
    'cerebras',
    'cline-pass',
    'deepseek',
    'fireworks',
    'inception',
    'kimi-coding',
    'minimax-coding-plan',
    'ollama-cloud',
    'openrouter',
    'cloudflare-workers-ai',
    'synthetic',
    'typesafe',
    'meta',
    'xai',
    'opencode-go',
    'opencode-zen',
    'google-platform',
    'openai-platform',
    'anthropic-platform',
  ])
})

// Google's fleet id is shared: antigravity-auth serves Google logins under the
// host provider `google`, and this plugin serves Google's API key under its
// own host provider `google-platform`. Only the auth method tells them apart.
test('a google row is mine as google-platform only when it is an API key', () => {
  for (const host of hosts) {
    const run = (extra: Partial<VaultRowFacts>, ids = ['google']) =>
      classifyRow(fact(ids, extra), facts(host), catalogEntries)
    expect(run({ authMethod: 'apikey' })).toEqual({
      kind: 'mine',
      member: 'google-platform',
    })
    expect(
      run({
        authMethod: 'antigravity',
        credentialType: 'oauth',
        refreshAdapter: 'antigravity',
      }),
    ).toEqual({ kind: 'not-mine' })
    for (const authMethod of ['oauth', 'chatgpt-like-unknown'])
      expect(run({ authMethod })).toEqual({
        kind: 'refused',
        code: 'reserved-provider',
      })
    expect(run({ authMethod: 'apikey' }, ['google', 'openai'])).toEqual({
      kind: 'refused',
      code: 'reserved-provider',
    })
    expect(run({ authMethod: 'apikey' }, ['google', 'meta'])).toEqual({
      kind: 'refused',
      code: 'mixed-services',
    })
    // The host id is not a fleet id: a row never names google-platform.
    expect(run({ authMethod: 'apikey' }, ['google-platform'])).toEqual({
      kind: 'refused',
      code: 'unsupported-provider',
    })
  }
})

test('library gates category and read and normalizes invalid classifications', async () => {
  const h = await harness([
    row('no-read', { operations: [] }),
    row('wrong-category', { categories: ['other'] }),
    row('refused', { providerIds: [] }),
    row('not-mine', { authMethod: 'chatgpt' }),
    row('mine'),
  ])
  expect(h.consumer.routingRows()).toHaveLength(1)
  const custody = new ClaustrumScopedCustody({
    client: h.client,
    readToken: async () => ({ token: '01'.repeat(32), token_generation: 1 }),
    family: {
      ...classifyingFamily(facts('pi')),
      classify: () => ({ kind: 'refused', code: 'server-secret' as never }),
    },
  })
  try {
    const inventory = await custody.discover()
    expect(inventory.refused).toEqual([
      { credentialId: 'refused', code: 'unclassified' },
      { credentialId: 'not-mine', code: 'unclassified' },
      { credentialId: 'mine', code: 'unclassified' },
    ])
  } finally {
    custody.close()
  }
})

test('shared vault fixtures retain the real metadata spelling and refresher presence', () => {
  for (const row of realVaultRows.filter((row) =>
    row.id.startsWith('apikey:'),
  )) {
    expect(row.credentialType).toBe('apikey')
    expect(row).not.toHaveProperty('refreshAdapter')
    if (row.id !== 'apikey:missing-auth-method')
      expect(row.authMethod).toBe('apikey')
  }
  expect(realVaultRows.find((row) => row.id === 'oauth:cursor')).toMatchObject({
    authMethod: 'oauth',
    credentialType: 'oauth',
    refreshAdapter: 'cursor',
    providerIds: [],
  })
  expect(realVaultRows.find((row) => row.id === 'oauth:meta')).toMatchObject({
    authMethod: 'oauth',
    credentialType: 'oauth',
    refreshAdapter: 'meta',
    providerIds: ['meta'],
  })
})

// Each host builds a separate discovery hub and private roster tree. Give each
// independent fixture its own test lifecycle instead of retaining three hubs.
for (const host of hosts)
  test(`real vault metadata serves API keys on every host and refuses missing authMethod (${host})`, () =>
    withTestTiming(
      `real vault metadata serves API keys on every host and refuses missing authMethod (${host})`,
      async () => {
        const h = await liveHarness(realVaultRows, host)
        const expected = [
          ['cerebras', 'apikey:cerebras'],
          ['opencode-go', 'apikey:opencode-go'],
          ['meta', 'oauth:meta'],
          ...(host === 'pi' ? [] : [['cline-pass', 'apikey:cline-pass']]),
          ...(host === 'opencode2'
            ? []
            : [['opencode', 'apikey:opencode-zen']]),
        ]
        for (const [provider, credentialId] of expected) {
          const consumer = h.consumers.get(provider as string)
          expect(consumer?.routingRows().map((row) => row.id)).toEqual([
            `vault:${credentialId}`,
          ])
          const entry = supportedProviders.find(
            (entry) => entry.hosts[host] === provider,
          )
          if (!consumer || !entry)
            throw new Error(`missing ${provider} on ${host}`)
          let authorization = ''
          const fetch = createFetch({
            consumer,
            entry,
            placeholder,
            fetch: async (request) => {
              authorization =
                (request as Request).headers.get('authorization') ?? ''
              return new Response('ok')
            },
          })
          await fetch(`${entry.origins[0]}/v1/chat/completions`, {
            headers: bearer,
          })
          expect(authorization).toBe(`Bearer secret-${credentialId}-1`)
        }
        expect(h.hub.refusals()).toMatchObject({
          notMine: 0,
          refused: expect.arrayContaining([
            {
              credentialId: 'apikey:missing-auth-method',
              code: 'unknown-auth-method',
            },
          ]),
        })
        const refusals = await vaultMenuText(
          {
            authority: async () => 'vault',
            // The inventory is unchanged: render the discovery we just tested,
            // rather than writing every provider's discovery lock a second time.
            // Menu refresh behavior is exercised separately in menu.test.ts.
            hub: {
              refresh: async () => {},
              watchState: () => h.hub.watchState(),
              keptReceiptState: () => h.hub.keptReceiptState(),
              refusals: () => h.hub.refusals(),
            },
            consumers: h.consumers,
            providerStatus: () => 'available',
          },
          'refusals',
        )
        expect(refusals).toContain('Rows left to other plugins: 0')
        expect(refusals).toContain(
          'apikey:missing-auth-method: unknown-auth-method',
        )
        expect(h.reads).not.toContain('apikey:missing-auth-method')
      },
    ))
