import { expect, onTestFinished, test } from 'bun:test'
import { ClaustrumConsumerError } from '@cortexkit/common-auth/claustrum'
import { placeholderSecret } from '@cortexkit/common-auth/opencode2'
import { routing } from '../../../core/test/routing-fixtures.ts'
import {
  checkOwnedHandshake,
  createHandshakeState,
  createVaultAdapter,
  redactFrame,
  socketKey,
} from '../../src/v2/adapter.ts'
import { vaultMethodId } from '../../src/v2/setup.ts'
import {
  type FakeHost,
  origin,
  row,
  scope,
  startServer,
  table,
  trigger,
} from './fakes.ts'

const provider = 'fixture-a'
const ws = 'wss://fixture.invalid'
const socketEntry = { ...table[0], handshakeOrigins: [ws] }
const socketURL = `${ws}/v1/responses`
const routingNoAnswer =
  'Thalamus routing did not answer, so this API key request was not sent.'
const bearer = (id: string) => ({
  authorization: `Bearer ${placeholderSecret(id)}`,
})

async function login(host: FakeHost, id = provider) {
  const method = host.methods.get(`${id}:${vaultMethodId}`)
  if (!method) throw new Error(`no vault method for ${id}`)
  return (await method.authorize({})).callback
}

function open(host: FakeHost, s = scope(provider), url = socketURL) {
  return trigger(host, 'experimental.ws.handshake', {
    ...s,
    headers: bearer(s.model.providerID),
    url,
  })
}

async function requestAuthorization(
  host: FakeHost,
  transport: 'http' | 'ws',
  kind: string,
) {
  const s = scope(provider, kind)
  if (transport === 'ws') return (await open(host, s)).headers.authorization
  const draft = await trigger(host, 'http.request', {
    ...s,
    request: new Request(`${origin}/v1`, { headers: bearer(provider) }),
  })
  return draft.request.headers.get('authorization')
}

const oauthRow = () =>
  row('a1', {
    credentialType: 'oauth',
    authMethod: 'oauth',
    refreshAdapter: provider,
  })

test('foreground model requests use the kept token on a transient refresh failure', async () => {
  const { host, vault } = await startServer({
    table: [socketEntry],
    rows: [oauthRow()],
  })
  await login(host)
  expect(await requestAuthorization(host, 'http', 'primary')).toBe(
    'Bearer secret-a1-1',
  )
  vault.version = 2
  for (const transport of ['http', 'ws'] as const) {
    for (const kind of ['primary', 'compaction', 'generate']) {
      vault.reads.length = 0
      vault.refreshFailures = 1
      expect(await requestAuthorization(host, transport, kind)).toBe(
        'Bearer secret-a1-1',
      )
      expect(vault.reads).toEqual(['a1'])
    }
  }
})

test('background titles refuse a transient refresh failure without retries or a kept token', async () => {
  const { host, vault } = await startServer({
    table: [socketEntry],
    rows: [oauthRow()],
  })
  await login(host)
  for (const transport of ['http', 'ws'] as const) {
    vault.reads.length = 0
    vault.refreshFailures = 1
    await expect(
      requestAuthorization(host, transport, 'title'),
    ).rejects.toThrow('the Claustrum vault did not authorize an account')
    expect(vault.reads).toEqual(['a1'])
  }
  for (const transport of ['http', 'ws'] as const) {
    expect(await requestAuthorization(host, transport, 'primary')).toBe(
      'Bearer secret-a1-1',
    )
    vault.reads.length = 0
    vault.refreshFailures = 1
    await expect(
      requestAuthorization(host, transport, 'title'),
    ).rejects.toThrow('the Claustrum vault did not authorize an account')
    expect(vault.reads).toEqual(['a1'])
  }
})

test('the handshake origin is checked again after the vault issues the receipt', async () => {
  const handshakeOrigins = [ws]
  const { host, lastCore, vault } = await startServer({
    table: [{ ...socketEntry, handshakeOrigins }],
  })
  await login(host)
  const consumer = lastCore()?.consumers.get(provider)
  if (!consumer) throw new Error('missing fixture consumer')
  const authorize = consumer.authorize.bind(consumer)
  consumer.authorize = async (...args) => {
    const receipt = await authorize(...args)
    handshakeOrigins.pop()
    return receipt
  }
  const draft = {
    ...scope(provider),
    url: socketURL,
    headers: bearer(provider),
  }
  await expect(
    trigger(host, 'experimental.ws.handshake', draft),
  ).rejects.toThrow('is never sent over WebSocket')
  expect(draft.headers).toEqual(bearer(provider))
  expect(vault.reads).toEqual(['a1'])
})

test('a foreign handshake clears an earlier pending owned handshake for that socket', () => {
  const state = createHandshakeState()
  const s = scope(provider)
  const key = socketKey(s.sessionID, s.kind)
  expect(
    checkOwnedHandshake(state, socketEntry, provider, {
      ...s,
      url: socketURL,
      headers: bearer(provider),
    }),
  ).toBeUndefined()
  expect(state.pending.get(key)).toBe(socketURL)
  expect(
    checkOwnedHandshake(state, socketEntry, provider, {
      ...s,
      url: socketURL,
      headers: {},
    }),
  ).toBeUndefined()
  expect(state.pending.get(key)).toBeUndefined()
})

async function adapterFixture() {
  const { host, lastCore, vault } = await startServer({
    table: [socketEntry],
    rows: [row('a1'), row('a2')],
  })
  await login(host)
  const consumer = lastCore()?.consumers.get(provider)
  if (!consumer) throw new Error('missing fixture consumer')
  const handshakes = createHandshakeState()
  const adapter = createVaultAdapter({
    entry: socketEntry,
    provider,
    consumer: async () => consumer,
    rateLimitMarks: new Map(),
    handshakes,
  })
  onTestFinished(() => adapter.dispose())
  const request = {
    providerID: provider,
    modelID: 'model',
    agent: 'build',
    kind: 'primary' as const,
  }
  const authorize = (accountId: string, sessionID: string) => {
    handshakes.pending.set(socketKey(sessionID, request.kind), socketURL)
    return adapter.accountHeaders({ ...request, sessionID, accountId })
  }
  return { adapter, consumer, handshakes, authorize, request, vault }
}

test('an accepted WS check permits just one read and only of the chosen account', async () => {
  const { adapter, consumer, authorize, request, vault } =
    await adapterFixture()
  const accountId = consumer.routingRows()[1]?.id
  if (!accountId) throw new Error('missing second account')
  const sessionID = 'chosen-second'
  const first = await authorize(accountId, sessionID)
  expect(first.headers).toEqual({
    authorization: ['Bearer', 'secret-a2-1'].join(' '),
  })
  expect(vault.reads).toEqual(['a2'])
  const next = await adapter.accountHeaders({
    ...request,
    sessionID,
    accountId,
  })
  expect(next.headers).toEqual({})
  expect(vault.reads).toEqual(['a2'])
})

test('WS error-frame redaction remembers a bounded set of recent keys per socket and request kind', async () => {
  const { consumer, handshakes, request, authorize } = await adapterFixture()
  const [first] = consumer.routingRows()
  const receipt = await consumer.authorize(first.id)
  let material = ''
  consumer.authorize = async () => ({ ...receipt, accessToken: material })
  const sessionID = 'rotating-socket'
  const key = socketKey(sessionID, request.kind)
  const keys = Array.from(
    { length: 16 },
    (_, i) => `synthetic-ws-credential-${i}-key`,
  )
  const refreshed = keys[keys.length - 3]
  const newest = keys[keys.length - 1]
  for (const value of [...keys.slice(0, -1), refreshed, newest]) {
    material = value
    await authorize(first.id, sessionID)
  }
  const retained = handshakes.served.get(key) ?? []
  expect(retained.length).toBeLessThan(keys.length)
  expect(new Set(retained).size).toBe(retained.length)
  expect(retained.slice(-2)).toEqual([refreshed, newest])
  const frame = JSON.stringify({
    type: 'error',
    message: `provider error: ${retained.join(' ')}`,
  })
  const redacted = redactFrame(handshakes, key, frame)
  expect(redacted).toContain('provider error:')
  for (const value of retained) expect(redacted).not.toContain(value)
  expect(redactFrame(handshakes, socketKey(sessionID, 'title'), frame)).toBe(
    frame,
  )
  expect(
    redactFrame(handshakes, socketKey('other-socket', request.kind), frame),
  ).toBe(frame)
})

test('WS redaction bounds socket history and refreshes a socket that serves again', async () => {
  const { consumer, handshakes, authorize } = await adapterFixture()
  const [first] = consumer.routingRows()
  const receipt = await consumer.authorize(first.id)
  consumer.authorize = async () => receipt
  const serve = (i: number) => authorize(first.id, `socket-${i}`)
  const key = (i: number) => socketKey(`socket-${i}`, 'primary')
  await serve(0)
  // Find the first eviction without depending on the exact cache capacity.
  let next = 1
  while (next < 512 && handshakes.served.has(key(0))) await serve(next++)
  expect(handshakes.served.has(key(0))).toBe(false)
  expect(handshakes.served.size).toBeLessThan(next)
  let oldestLive = 1
  while (oldestLive < next && !handshakes.served.has(key(oldestLive)))
    oldestLive++
  expect(oldestLive).toBeLessThan(next - 1)
  await serve(oldestLive)
  await serve(next)
  expect(handshakes.served.size).toBeLessThan(next + 1)
  const frame = JSON.stringify({
    type: 'error',
    message: `provider error: ${receipt.accessToken}`,
  })
  for (const i of [oldestLive, next - 1, next]) {
    expect(handshakes.served.has(key(i))).toBe(true)
    const redacted = redactFrame(handshakes, key(i), frame)
    expect(redacted).toContain('provider error:')
    expect(redacted).not.toContain(receipt.accessToken)
  }
})

test('a class B owned handshake cannot fill the account path and reads no key', async () => {
  const id = 'fixture-b'
  const { host, vault } = await startServer({
    table: [{ ...table[1], handshakeOrigins: [ws] }],
    rows: [row('b1', { providerIds: [id] })],
  })
  await login(host, id)
  await expect(open(host, scope(id))).rejects.toThrow(
    'only serves keys sent in Authorization',
  )
  expect(vault.reads).toEqual([])
})

test('a routed WS handshake requires the issued receipt to name the chosen credential', async () => {
  const { adapter, consumer, authorize, request, vault } =
    await adapterFixture()
  const accountId = consumer.routingRows()[1].id
  routing(async () => ({ account_id: 'listed-a2' }))
  expect(
    await adapter.chooseAccount({
      ...request,
      sessionID: 'matching',
      phase: 'request',
    }),
  ).toBe(accountId)
  await expect(authorize(accountId, 'matching')).resolves.toMatchObject({
    headers: { authorization: 'Bearer secret-a2-1' },
  })
  expect(vault.reads).toEqual(['a2'])
  expect(
    await adapter.chooseAccount({
      ...request,
      sessionID: 'mismatch',
      phase: 'request',
    }),
  ).toBe(accountId)
  const issueReceipt = consumer.authorize.bind(consumer)
  consumer.authorize = async (...args) => ({
    ...(await issueReceipt(...args)),
    credentialId: 'other-credential',
  })
  await expect(authorize(accountId, 'mismatch')).rejects.toHaveProperty(
    'message',
    routingNoAnswer,
  )
})

test('routed HTTP forwards only a receipt that matches the chosen credential', async () => {
  const { adapter, consumer, request: model, vault } = await adapterFixture()
  const chosen = consumer.routingRows()[1].id
  routing(async () => ({ account_id: 'listed-a2' }))
  const prepare = async (sessionID: string) => {
    const input = { ...model, sessionID }
    const accountId = await adapter.chooseAccount({
      ...input,
      phase: 'request',
    })
    if (accountId !== chosen)
      throw new Error('expected the second vault account')
    const { attempt: data } = await adapter.accountHeaders({
      ...input,
      accountId,
    })
    if (typeof data !== 'object' || data === null)
      throw new Error('expected a vault attempt')
    const request = new Request(`${origin}/v1`, { headers: bearer(provider) })
    return {
      ...input,
      accountId,
      request,
      attempt: {
        ...input,
        accountId,
        data,
        attemptId: sessionID,
        transport: 'http' as const,
      },
    }
  }
  const matching = await prepare('matching')
  await expect(
    Promise.resolve(adapter.rewriteRequest?.(matching)).then((outgoing) =>
      outgoing?.headers.get('authorization'),
    ),
  ).resolves.toBe('Bearer secret-a2-1')
  expect(vault.reads).toEqual(['a2'])
  const mismatch = await prepare('mismatch')
  const issueReceipt = consumer.authorize.bind(consumer)
  consumer.authorize = async (...args) => ({
    ...(await issueReceipt(...args)),
    credentialId: 'other-credential',
  })
  await expect(adapter.rewriteRequest?.(mismatch)).rejects.toHaveProperty(
    'message',
    routingNoAnswer,
  )
})

test.each([
  ['unavailable', 'could not be reached'],
  ['not-active', 'vault mode is off'],
  ['route-unavailable', 'no longer serves this account'],
  ['route-declined', 'no vault account'],
] as const)(
  'a terminal %s rejection from consumer.authorize refuses the draft with fixed text',
  async (kind, message) => {
    const { host, lastCore, vault } = await startServer({
      table: [socketEntry],
      rows: [row('a1'), row('a2')],
    })
    await login(host)
    const s = scope(provider)
    const httpDraft = () => ({
      ...s,
      request: new Request(`${origin}/v1`, { headers: bearer(provider) }),
    })
    const wsDraft = () => ({ ...s, url: socketURL, headers: bearer(provider) })
    // The HTTP hook's route-unavailable rejection has its own test, so cover
    // that rejection here only on WebSocket.
    const checkHttp = kind !== 'route-unavailable'
    if (checkHttp) {
      const warm = await trigger(host, 'http.request', httpDraft())
      expect(warm.request.headers.get('authorization')).toBe(
        'Bearer secret-a1-1',
      )
      expect(vault.reads).toEqual(['a1'])
    }
    const warm = await trigger(host, 'experimental.ws.handshake', wsDraft())
    expect(warm.headers).toEqual({ authorization: 'Bearer secret-a1-1' })
    const warmReads = checkHttp ? ['a1', 'a1'] : ['a1']
    expect(vault.reads).toEqual(warmReads)
    const consumer = lastCore()?.consumers.get(provider)
    if (!consumer) throw new Error('missing fixture consumer')
    const calls: string[] = []
    consumer.authorize = async (route) => {
      calls.push(route)
      throw new ClaustrumConsumerError(kind, 'private fixture error')
    }
    const expectRefusal = async (attempt: Promise<unknown>) => {
      const error = await attempt.catch((e: unknown) => e)
      expect(error).toBeInstanceOf(Error)
      expect(error).toHaveProperty('message', expect.stringContaining(message))
      expect(error).not.toHaveProperty(
        'message',
        expect.stringContaining('private fixture error'),
      )
      expect(calls.splice(0)).toEqual([consumer.routingRows()[0].id])
      expect(vault.reads).toEqual(warmReads)
    }
    if (checkHttp) {
      const draft = httpDraft()
      await expectRefusal(trigger(host, 'http.request', draft))
      expect([...draft.request.headers]).toEqual(
        Object.entries(bearer(provider)),
      )
    }
    const draft = wsDraft()
    await expectRefusal(trigger(host, 'experimental.ws.handshake', draft))
    expect(draft.headers).toEqual(bearer(provider))
  },
)
