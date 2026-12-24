// Cloudflare Workers AI on the real Pi CLI, with Pi's own model catalog and no
// CLOUDFLARE_ACCOUNT_ID: a models.json base URL only moves Pi's address for it
// to the mock and keeps Pi's account placeholder in the path.
import { describe, expect, setDefaultTimeout, test } from 'bun:test'
import {
  agentDir,
  e2e,
  fakeVault,
  mockProvider,
  type PiOptions,
  placeholderOf,
  readAuth,
  row,
  secretOf,
  startPi,
} from './harness.ts'

setDefaultTimeout(120_000)

const provider = 'cloudflare-workers-ai'
const first = '0123456789abcdef0123456789abcdef'
const second = 'fedcba9876543210fedcba9876543210'
const chat = (account: string) =>
  `/client/v4/accounts/${account}/ai/v1/chat/completions`
const template = '/client/v4/accounts/{CLOUDFLARE_ACCOUNT_ID}/ai/v1'
const connected = `${provider} now uses keys from the Claustrum vault`
const cf = (id: string, accountId?: string) => row(id, provider, { accountId })

async function world(
  rows: ReturnType<typeof row>[],
  auth?: Record<string, unknown>,
) {
  const mock = await mockProvider()
  const vault = await fakeVault(rows)
  const agent = await agentDir({
    models: {
      [provider]: {
        baseUrl: `${mock.origin}${template}`,
        models: [
          {
            id: 'redirected',
            baseUrl: `${mock.origin}${template}/redirect/307`,
          },
        ],
      },
    },
    auth,
  })
  const launch = (extra: Partial<PiOptions> = {}) =>
    startPi({
      agent,
      mock,
      vault,
      confirm: true,
      config: { shipped: true },
      ...extra,
    })
  return { mock, vault, agent, launch }
}

type Pi = Awaited<ReturnType<typeof startPi>>

async function builtin(pi: Pi) {
  const model = (await models(pi)).find(({ id }) => id !== 'redirected')
  if (!model) throw new Error('Pi offers no Cloudflare model')
  return model.id
}

async function models(pi: Pi) {
  const listed = await pi.command({ type: 'get_available_models' })
  return (
    (listed?.models ?? []) as { provider: string; id: string; api: string }[]
  ).filter((model) => model.provider === provider)
}

describe.skipIf(!e2e)('Cloudflare Workers AI on the real Pi host', () => {
  test('two vault keys each reach their own account without a configured account id', async () => {
    const { mock, vault, agent, launch } = await world([
      cf('a1', first),
      cf('a2', second),
    ])
    let pi = await launch()
    expect(await pi.slash(`/claustrum use ${provider}`)).toContain(connected)
    expect(await readAuth(agent.authPath)).toEqual({
      [provider]: { type: 'api_key', key: placeholderOf(provider) },
    })
    const offered = await models(pi)
    expect(new Set(offered.map((model) => model.api))).toEqual(
      new Set(['openai-completions']),
    )
    const model = await builtin(pi)
    expect(await pi.turn(provider, model)).toMatchObject({
      text: 'served-ok',
      error: '',
    })
    const sent = () =>
      mock.seen.map((request) => [request.path, request.headers.authorization])
    expect(sent()).toEqual([[chat(first), `Bearer ${secretOf('a1')}`]])

    // The placeholder is there from the start this time, and only a2 is left.
    await pi.stop()
    vault.rows.splice(0, vault.rows.length, cf('a2', second))
    pi = await launch()
    expect(await pi.turn(provider, model)).toMatchObject({
      text: 'served-ok',
      error: '',
    })
    expect(sent().at(-1)).toEqual([chat(second), `Bearer ${secretOf('a2')}`])
    expect(JSON.stringify(mock.seen)).not.toContain(placeholderOf(provider))
    expect(pi.output()).not.toContain(second)
  })

  test('a cross-origin redirect is not followed with the vault key', async () => {
    const { mock, launch } = await world([cf('a1', first)])
    const pi = await launch()
    expect(await pi.slash(`/claustrum use ${provider}`)).toContain(connected)
    expect((await pi.turn(provider, 'redirected')).text).toBe('')
    expect(mock.seen.at(-1)).toMatchObject({
      path: `/client/v4/accounts/${first}/ai/v1/redirect/307/chat/completions`,
      headers: { authorization: `Bearer ${secretOf('a1')}` },
    })
    expect(mock.second).toEqual([])
  })

  test('a vault key without an account id is refused and nothing is sent', async () => {
    const { mock, launch } = await world([cf('a1')])
    const pi = await launch()
    expect(await pi.slash(`/claustrum use ${provider}`)).toContain(connected)
    const model = await builtin(pi)
    const refused = await pi.turn(provider, model)
    expect(refused.error).toContain(
      "the vault has no account id for this cloudflare-workers-ai key on this computer yet, so the key can't be used here. Nothing was sent.",
    )
    expect(mock.seen).toEqual([])
  })

  test("a person's own Cloudflare login keeps its account id and is sent unchanged", async () => {
    const { mock, vault, launch } = await world([cf('a1', first)], {
      [provider]: {
        type: 'api_key',
        key: 'user-own-key',
        env: { CLOUDFLARE_ACCOUNT_ID: 'own-account' },
      },
    })
    const pi = await launch()
    const model = await builtin(pi)
    expect(await pi.turn(provider, model)).toMatchObject({
      text: 'served-ok',
      error: '',
    })
    expect(
      mock.seen.map((request) => [request.path, request.headers.authorization]),
    ).toEqual([[chat('own-account'), 'Bearer user-own-key']])
    expect(vault.reads).toEqual([])
  })
})
