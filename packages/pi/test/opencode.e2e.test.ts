// OpenCode Go, Zen and Fireworks on the real Pi CLI with Pi's own catalog: each
// service answers on several of Pi's apis, and a models.json base URL only
// moves its address to the mock.
import { describe, expect, setDefaultTimeout, test } from 'bun:test'
import { readFile, writeFile } from 'node:fs/promises'
import path from 'node:path'
import {
  launchId,
  trustFile,
  withdrawnText,
} from '../../core/test/catalog-trust-fixture.ts'
import {
  replaysHistory,
  serviceShape,
  serviceText,
  serviceUsage,
} from '../../core/test/opencode-service.ts'
import { toolPath, toolResult } from '../../core/test/platform-wire.ts'
import {
  agentDir,
  e2e,
  fakeVault,
  mockProvider,
  placeholderOf,
  readAuth,
  row,
  secretOf,
  startPi,
  until,
} from './harness.ts'

setDefaultTimeout(180_000)

const keyHeaders = {
  'openai-completions': 'authorization',
  'openai-responses': 'authorization',
  'anthropic-messages': 'x-api-key',
  'google-generative-ai': 'x-goog-api-key',
} as const
type Service = 'opencode-go' | 'opencode' | 'fireworks'
const apisOf = (provider: Service) =>
  provider === 'fireworks'
    ? (['openai-completions', 'anthropic-messages'] as const)
    : (Object.keys(keyHeaders) as (keyof typeof keyHeaders)[])

// Writes the billing reports of the Pi process that loads it to a file.
const billingPreload = path.join(
  import.meta.dir,
  '../../opencode/test/v2/e2e/billing-preload.ts',
)

async function world(
  provider: Service,
  options: {
    auth?: Record<string, unknown>
    billing?: boolean
    env?: Record<string, string>
  } = {},
) {
  const mock = await mockProvider()
  const fleetId = provider === 'fireworks' ? 'fireworks-ai' : provider
  const vault = await fakeVault([
    row('k1', fleetId),
    row('k2', fleetId, { accountId: 'account-k2' }),
  ])
  const agent = await agentDir({
    models: {
      [provider]: {
        baseUrl: `${mock.origin}/service`,
        // An api whose key the plugin could not place.
        models: [{ id: 'elsewhere', api: 'mistral-conversations' }],
      },
    },
    auth: options.auth,
  })
  const billing = path.join(agent.home, 'billing.jsonl')
  await writeFile(path.join(agent.home, toolPath), `${toolResult}\n`)
  const pi = await startPi({
    agent,
    mock,
    vault,
    confirm: true,
    config: { shipped: true },
    ...(options.billing
      ? {
          extensions: [billingPreload],
          env: { CLAUSTRUM_AUTH_E2E_BILLING: billing },
        }
      : { env: options.env }),
  })
  const models = async () => {
    const listed = await pi.command({ type: 'get_available_models' })
    return (
      (listed?.models ?? []) as { provider: string; id: string; api: string }[]
    ).filter((model) => model.provider === provider)
  }
  return { mock, vault, agent, pi, models, billing }
}

describe.skipIf(!e2e)('services with several apis on the real Pi host', () => {
  test.each(['opencode-go', 'opencode', 'fireworks'] as const)(
    '%s offers the models of all its chat apis, and each sends the key only in its own header and origin',
    async (provider) => {
      const { mock, vault, agent, pi, models } = await world(provider)
      expect(await pi.slash(`/claustrum use ${provider}`)).toContain(
        `${provider} now uses keys from the Claustrum vault`,
      )
      expect((await readAuth(agent.authPath))[provider]?.key).toBe(
        placeholderOf(provider),
      )
      const offered = await models()
      const apis = apisOf(provider)
      const counts = Object.fromEntries(
        apis.map((api) => [
          api,
          offered.filter((model) => model.api === api).length,
        ]),
      )
      console.log(`${provider} models on Pi: ${JSON.stringify(counts)}`)
      // Every chat model of Pi's catalog, and nothing on another api.
      expect(Object.values(counts).every((count) => count > 0)).toBe(true)
      expect(offered).toHaveLength(
        Object.values(counts).reduce((sum, count) => sum + count, 0),
      )
      const [first, second] = [secretOf('k1'), secretOf('k2')]
      const keys = (from: number, secret = first) =>
        mock.seen
          .slice(from)
          .map((request) =>
            Object.entries(request.headers).filter(([, value]) =>
              String(value).includes(secret),
            ),
          )
      for (const api of apis) {
        const header = keyHeaders[api]
        const model = offered.find((item) => item.api === api)
        if (!model) throw new Error(`no ${api} model`)
        const placed: [string, string][] = [
          [header, header === 'authorization' ? `Bearer ${first}` : first],
        ]
        // Earlier tool results would end the stand-in's tool call at once.
        await pi.command({ type: 'new_session' })
        let from = mock.seen.length
        expect({
          api,
          ...(await pi.turn(provider, model.id, `Read ${toolPath}.`)),
        }).toMatchObject({ api, text: serviceText, error: '' })
        expect({ api, keys: keys(from) }).toEqual({
          api,
          keys: [placed, placed],
        })
        // Pi's own routing header stays on every api.
        expect(
          mock.seen.at(-1)?.headers[
            provider === 'fireworks'
              ? 'x-session-affinity'
              : 'x-opencode-session'
          ],
        ).toBeString()
        const replay = mock.seen.at(-1)
        const shape = serviceShape(
          new URL(replay?.path ?? '', mock.origin).pathname,
        )
        if (!shape) throw new Error(`unknown path ${replay?.path}`)
        expect({
          api,
          replayed: replaysHistory(shape, replay?.body ?? '', toolResult),
        }).toEqual({ api, replayed: true })

        from = mock.seen.length
        mock.service((request, response) => {
          response.writeHead(307, {
            location: `${mock.secondOrigin}${request.path}`,
          })
          response.end()
        })
        const redirected = await pi.turn(provider, model.id)
        expect(redirected.text).toBe('')
        expect(keys(from)).toEqual([placed])
        expect(mock.second).toEqual([])
        mock.service()
      }
      expect(JSON.stringify(mock.seen)).not.toContain(placeholderOf(provider))
      expect(vault.reports).toEqual([])

      // A 429 sets the first key aside for a while, whichever header it was in.
      const api = apis.at(-1) as (typeof apis)[number]
      const header = keyHeaders[api]
      const model = offered.find((item) => item.api === api)?.id as string
      const answer = (status: number, message: string) =>
        mock.service((request, response) => {
          if (status === 429) mock.service()
          response.writeHead(status, {
            'content-type': 'application/json',
            'retry-after': '120',
          })
          response.end(
            JSON.stringify({
              error: {
                code: status,
                message: `${message} ${request.headers[header]}`,
              },
            }),
          )
        })
      let from = mock.seen.length
      answer(429, 'quota')
      expect(await pi.turn(provider, model, 'Say hello.')).toMatchObject({
        text: serviceText,
        error: '',
      })
      expect(
        mock.seen
          .slice(from)
          .map((request) => request.headers[header])
          .slice(0, 2),
      ).toEqual([first, second])
      // A 401 is reported once for the key that was sent, and never shown.
      // The first key is still set aside, so no other account is left to try.
      from = mock.seen.length
      answer(401, 'bad key')
      const refused = await pi.turn(provider, model, 'Say hello.')
      expect(refused.error).toContain('bad key')
      expect(
        mock.seen.slice(from).map((request) => request.headers[header]),
      ).toEqual([second])
      expect(vault.reports.map((item) => item.credentialId)).toEqual(['k2'])
      for (const secret of [first, second])
        expect(pi.output()).not.toContain(secret)
    },
  )

  test('a Fireworks Messages reply is billed by its own shape', async () => {
    const provider = 'fireworks'
    const { pi, models, billing } = await world(provider, { billing: true })
    await pi.slash(`/claustrum use ${provider}`)
    const model = (await models()).find(
      (item) => item.api === 'anthropic-messages',
    )
    if (!model) throw new Error('no anthropic-messages model')
    expect(await pi.turn(provider, model.id, 'Say hello.')).toMatchObject({
      text: serviceText,
      error: '',
    })
    const reports = async () =>
      (await readFile(billing, 'utf8').catch(() => ''))
        .split('\n')
        .filter(Boolean)
        .map((line) => JSON.parse(line) as Record<string, unknown>)
    // The tool call and the text after it.
    await until(async () => (await reports()).length === 2)
    for (const report of await reports()) {
      expect(report).toMatchObject({ provider, outcome: 'completed' })
      expect(report.usage).toEqual(serviceUsage.messages)
    }
  })

  test.each(['opencode-go', 'fireworks'] as const)(
    "a person's own %s key is sent unchanged on every api",
    async (provider) => {
      const { mock, vault, pi, models } = await world(provider, {
        auth: { [provider]: { type: 'api_key', key: 'user-own-key' } },
      })
      const offered = await models()
      for (const api of apisOf(provider)) {
        const header = keyHeaders[api]
        const model = offered.find((item) => item.api === api)
        if (!model) throw new Error(`no ${api} model`)
        expect(await pi.turn(provider, model.id, 'Say hello.')).toMatchObject({
          error: '',
        })
        expect(mock.seen.at(-1)?.headers[header]).toBe(
          header === 'authorization' ? 'Bearer user-own-key' : 'user-own-key',
        )
      }
      expect(vault.reads).toEqual([])
    },
  )

  // Thalamus names the file with the model list's state to the hosts it starts.
  const checkedBy = (file: string) => ({
    CORTEXKIT_MODEL_FACTS_TRUST: file,
    CORTEXKIT_MODEL_FACTS_TRUST_ID: launchId,
  })
  // Longer than a host goes on using the state it last read.
  const untilRead = () => Bun.sleep(1_500)

  test("a withdrawn model list stops a person's own key on every api, and the check changes nothing before", async () => {
    const provider = 'opencode-go'
    const mock = await mockProvider()
    const vault = await fakeVault([row('k1', provider)])
    const agent = await agentDir({
      models: {
        [provider]: {
          baseUrl: `${mock.origin}/service`,
          models: [{ id: 'elsewhere', api: 'mistral-conversations' }],
        },
      },
      auth: { [provider]: { type: 'api_key', key: 'user-own-key' } },
    })
    await writeFile(path.join(agent.home, toolPath), `${toolResult}\n`)
    const trust = await trustFile({ state: 'verified' })
    const apis = [...apisOf(provider), 'mistral-conversations'] as const

    const run = async (name: string, env?: Record<string, string>) => {
      const registrations = path.join(agent.home, `${name}.jsonl`)
      const pi = await startPi({
        agent,
        mock,
        vault,
        config: { shipped: true, registrations },
        env,
      })
      const listed = await pi.command({ type: 'get_available_models' })
      const models = (
        (listed?.models ?? []) as {
          provider: string
          id: string
          api: string
        }[]
      ).filter((model) => model.provider === provider)
      const turns = []
      for (const api of apis) {
        const model = models.find((item) => item.api === api)
        if (!model) throw new Error(`no ${api} model`)
        await pi.command({ type: 'new_session' })
        const from = mock.seen.length
        const recorded = pi.records.length
        const turn = await pi.turn(provider, model.id, `Read ${toolPath}.`)
        const sent = mock.seen.slice(from)
        expect({ api, sent: sent.length > 0 }).toEqual({ api, sent: true })
        for (const request of sent)
          expect(JSON.stringify(request.headers)).toContain('user-own-key')
        turns.push({
          api,
          turn,
          sent,
          events: pi.records
            .slice(recorded)
            .filter((record) => record.type !== 'response')
            .map((record) => [
              record.type,
              (record.assistantMessageEvent as { type?: string } | undefined)
                ?.type,
            ]),
        })
      }
      const seen = JSON.stringify({ models, turns })
        // Pi draws these anew for each session and turn.
        .replace(/[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}/gu, 'uuid')
        // pi-ai puts the current time in the id of a Google tool call.
        .replace(/\bread_\d+_\d+\b/gu, 'read-call')
      const registered = (await readFile(registrations, 'utf8'))
        .split('\n')
        .filter(Boolean)
        .map((line) => JSON.parse(line) as { name: string; models: unknown })
        .filter((entry) => entry.name === provider)
      return { pi, models, registered, seen: JSON.parse(seen) }
    }

    const plain = await run('plain')
    await plain.pi.stop()
    const checked = await run('checked', checkedBy(trust.file))
    expect(checked.seen).toEqual(plain.seen)
    // Without Thalamus the plugin registers its settings alone, as Pi's
    // provider settings and without models of its own.
    const settings = { name: provider, models: null }
    const whole = { name: provider, models: plain.models.length }
    expect(plain.registered.length).toBeGreaterThan(0)
    // Pi starts the plugin again for each session.
    expect(plain.registered).toEqual(plain.registered.map(() => settings))
    expect(checked.registered).toEqual(
      plain.registered.flatMap(() => [settings, whole]),
    )

    await trust.set({ state: 'withdrawn' })
    await untilRead()
    const from = mock.seen.length
    for (const api of apis) {
      const model = checked.models.find((item) => item.api === api)
      expect({
        api,
        ...(await checked.pi.turn(provider, model?.id ?? '', 'Say hello.')),
      }).toEqual({ api, text: '', stopReason: 'error', error: withdrawnText })
    }
    expect(mock.seen.slice(from)).toEqual([])
    expect(vault.reads).toEqual([])
  })

  test('the check stays on every api when the vault takes a provider over and hands it back', async () => {
    const provider = 'opencode-go'
    const trust = await trustFile({ state: 'verified' })
    const { mock, pi, models } = await world(provider, {
      env: { ...checkedBy(trust.file), OPENCODE_API_KEY: 'user-env-key' },
    })
    const offered = await models()
    const send = async (key: string) => {
      for (const api of apisOf(provider)) {
        const model = offered.find((item) => item.api === api)
        const from = mock.seen.length
        const { error } = await pi.turn(provider, model?.id ?? '', 'Say hello.')
        expect({ api, error }).toEqual({ api, error: '' })
        const sent = mock.seen.slice(from)
        expect(sent.length).toBeGreaterThan(0)
        for (const { headers } of sent)
          expect(String(headers[keyHeaders[api]]).replace('Bearer ', '')).toBe(
            key,
          )
      }
    }
    await send('user-env-key')
    expect(await pi.slash(`/claustrum use ${provider}`)).toContain(
      `${provider} now uses keys from the Claustrum vault`,
    )
    await send(secretOf('k1'))
    await pi.slash(`/claustrum release ${provider}`)
    // Pi's own catalog again, with the model on the api the vault never serves.
    expect(await models()).toEqual(offered)
    await send('user-env-key')
    await trust.set({ state: 'withdrawn' })
    await untilRead()
    const from = mock.seen.length
    for (const model of new Map(
      offered.map((model) => [model.api, model]),
    ).values())
      expect(await pi.turn(provider, model.id, 'Say hello.')).toMatchObject({
        error: withdrawnText,
      })
    expect(mock.seen.slice(from)).toEqual([])
  })
})
