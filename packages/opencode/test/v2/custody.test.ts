import { expect, onTestFinished, test } from 'bun:test'
import {
  servingCallbacks,
  supportedProviders,
} from '@cortexkit/claustrum-auth-core'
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

test.each(['fixture-user@', ':fixture-pass@'])(
  'WS rejects URL user info %s without a vault read',
  async (userInfo) => {
    const { host, vault } = await startServer({ table: [socketEntry] })
    await login(host)
    await expect(
      open(host, scope(provider), `wss://${userInfo}fixture.invalid/v1`),
    ).rejects.toThrow('is only sent over WebSocket to')
    expect(vault.reads).toEqual([])
  },
)

test('the shipped xAI allowlist refuses an unrelated WS origin and redacts the served key on its socket', async () => {
  const entry = supportedProviders.find(
    (candidate) => candidate.service === 'xai',
  )
  if (!entry) throw new Error('missing xAI provider')
  const { host, vault } = await startServer({
    table: [entry],
    catalog: [{ id: 'xai' }],
    rows: [row('sample-xai', { providerIds: ['xai'] })],
  })
  await login(host, 'xai')
  const s = scope('xai')
  await expect(
    open(host, s, 'wss://other.invalid/v1/responses'),
  ).rejects.toThrow('is only sent over WebSocket to')
  expect(vault.reads).toEqual([])
  const url = 'wss://api.x.ai/v1/responses'
  const opened = open(host, s, url)
  await expect(opened).resolves.toHaveProperty('url', url)
  const handshake = await opened
  const token = handshake.headers.authorization.slice('Bearer '.length)
  expect(vault.reads).toEqual(['sample-xai'])
  const frame = JSON.stringify({
    type: 'error',
    error: { message: `echo ${token}` },
  })
  const incoming = await trigger(host, 'experimental.ws.receive', {
    ...s,
    frame,
  })
  expect(incoming.frame).toContain('echo ')
  expect(incoming.frame).not.toContain(token)
})

test('an owned handshake is refused if an intervening hook changes only the path', async () => {
  const { host, vault } = await startServer({ table: [socketEntry] })
  await login(host)
  const hooks = host.hooks.get('experimental.ws.handshake')
  if (!hooks) throw new Error('missing handshake hooks')
  hooks.splice(1, 0, {
    providerID: provider,
    callback: ((draft: { url: string }) => {
      draft.url = `${ws}/different`
    }) as never,
  })
  const draft = {
    ...scope(provider),
    url: socketURL,
    headers: bearer(provider),
  }
  await expect(
    trigger(host, 'experimental.ws.handshake', draft),
  ).rejects.toThrow('is only sent over WebSocket to')
  expect(draft.headers).toEqual(bearer(provider))
  expect(vault.reads).toEqual(['a1'])
})

test('the handshake origin is checked again after the vault issues the receipt', async () => {
  const handshakeOrigins = [ws]
  const { host, lastCore } = await startServer({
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
})

test('the origin refusal precedes a placement refusal on an owned WS handshake', async () => {
  const id = 'fixture-c'
  const { host, vault } = await startServer({
    table: [{ ...table[2], handshakeOrigins: [ws] }],
    rows: [row('c1', { providerIds: [id] })],
  })
  await login(host, id)
  await expect(open(host, scope(id), 'wss://other.invalid/v1')).rejects.toThrow(
    'is only sent over WebSocket to',
  )
  expect(vault.reads).toEqual([])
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
  const { host, lastCore } = await startServer({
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
  return { adapter, consumer, handshakes, authorize, request }
}

test('an accepted WS check permits just one read and only of the chosen account', async () => {
  const { adapter, consumer, authorize, request } = await adapterFixture()
  const accountId = consumer.routingRows()[1]?.id
  if (!accountId) throw new Error('missing second account')
  const sessionID = 'chosen-second'
  const first = await authorize(accountId, sessionID)
  expect(first.headers).toEqual({
    authorization: ['Bearer', 'secret-a2-1'].join(' '),
  })
  const next = await adapter.accountHeaders({
    ...request,
    sessionID,
    accountId,
  })
  expect(next.headers).toEqual({})
})

test('WS frame redaction retains the last four distinct keys and isolates request kinds', async () => {
  const { consumer, handshakes, request, authorize } = await adapterFixture()
  const [first] = consumer.routingRows()
  const receipt = await consumer.authorize(first.id)
  let material = ''
  consumer.authorize = async () => ({ ...receipt, accessToken: material })
  const sessionID = 'rotating-socket'
  const key = socketKey(sessionID, request.kind)
  const otherKey = socketKey(sessionID, 'title')
  const [oldest, ...recent] = ['a', 'b', 'c', 'd', 'e'].map(
    (suffix) => `synthetic-ws-credential-${suffix}`,
  )
  for (const value of [oldest, ...recent.slice(0, 3), recent[2], recent[3]]) {
    material = value
    await authorize(first.id, sessionID)
  }
  const frame = JSON.stringify({
    type: 'error',
    message: [oldest, ...recent].join(' '),
  })
  const redacted = redactFrame(handshakes, key, frame)
  // The four-key limit controls the redaction work for each frame.
  expect(redacted).toContain(oldest)
  for (const value of recent) expect(redacted).not.toContain(value)
  expect(redactFrame(handshakes, otherKey, frame)).toBe(frame)
})

test('WS redaction retains 256 sockets and refreshes the socket that serves again', async () => {
  const { consumer, handshakes, authorize } = await adapterFixture()
  const [first] = consumer.routingRows()
  const receipt = await consumer.authorize(first.id)
  consumer.authorize = async () => receipt
  for (let i = 0; i < 256; i++) await authorize(first.id, `socket-${i}`)
  const frame = JSON.stringify({ type: 'error', message: receipt.accessToken })
  const redact = (i: number) =>
    redactFrame(handshakes, socketKey(`socket-${i}`, 'primary'), frame)
  expect(redact(0)).not.toContain(receipt.accessToken)
  await authorize(first.id, 'socket-0')
  await authorize(first.id, 'socket-256')
  expect(redact(0)).not.toContain(receipt.accessToken)
  expect(redact(1)).toBe(frame)
})

test('HTTP keeps binary body bytes and serves the key only in Authorization', async () => {
  const { host, vault } = await startServer({ table: [socketEntry] })
  await login(host)
  const bytes = Uint8Array.of(0, 0xff, 0xc0, 0x80, 10)
  const request = new Request(`${origin}/v1?keep=1`, {
    method: 'POST',
    headers: {
      ...bearer(provider),
      'content-type': 'application/octet-stream',
    },
    body: bytes,
  })
  const forwarded = trigger(host, 'http.request', {
    ...scope(provider),
    request,
  })
  await expect(forwarded).resolves.toHaveProperty('request')
  const outgoing = await forwarded
  expect([...new Uint8Array(await outgoing.request.arrayBuffer())]).toEqual([
    ...bytes,
  ])
  expect([...outgoing.request.headers]).toEqual([
    ['authorization', ['Bearer', 'secret-a1-1'].join(' ')],
    ['content-type', 'application/octet-stream'],
  ])
  expect(outgoing.request.url).toBe(request.url)
  expect(vault.reads).toEqual(['a1'])
})

test('the HTTP receipt replaces the placeholder in exactly one header', async () => {
  const { consumer } = await adapterFixture()
  const callbacks = servingCallbacks({
    entry: socketEntry,
    placeholder: placeholderSecret(provider),
    consumer,
  })
  const outgoing = await callbacks.request(
    new URL(`${origin}/v1`),
    new Headers(bearer(provider)),
  )
  expect(outgoing?.headers && [...outgoing.headers]).toEqual([
    ['authorization', ['Bearer', 'secret-a1-1'].join(' ')],
  ])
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
  const { adapter, consumer, authorize, request } = await adapterFixture()
  const [first] = consumer.routingRows()
  const receipt = await consumer.authorize(first.id)
  routing(async () => ({ account_id: 'listed-a1' }))
  expect(
    await adapter.chooseAccount({
      ...request,
      sessionID: 'matching',
      phase: 'request',
    }),
  ).toBe(first.id)
  await expect(authorize(first.id, 'matching')).resolves.toMatchObject({
    headers: { authorization: ['Bearer', receipt.accessToken].join(' ') },
  })
  expect(
    await adapter.chooseAccount({
      ...request,
      sessionID: 'mismatch',
      phase: 'request',
    }),
  ).toBe(first.id)
  consumer.authorize = async () => ({
    ...receipt,
    credentialId: 'other-credential',
  })
  await expect(authorize(first.id, 'mismatch')).rejects.toHaveProperty(
    'message',
    routingNoAnswer,
  )
})

test('routed HTTP forwards only a receipt that matches the chosen credential', async () => {
  const { adapter, consumer, request: model } = await adapterFixture()
  const [first] = consumer.routingRows()
  const receipt = await consumer.authorize(first.id)
  routing(async () => ({ account_id: 'listed-a1' }))
  const prepare = async (sessionID: string) => {
    const input = { ...model, sessionID }
    const accountId = await adapter.chooseAccount({
      ...input,
      phase: 'request',
    })
    expect(accountId).toBe(first.id)
    const { attempt: data } = await adapter.accountHeaders({
      ...input,
      accountId: first.id,
    })
    if (typeof data !== 'object' || data === null)
      throw new Error('expected a vault attempt')
    const request = new Request(`${origin}/v1`, { headers: bearer(provider) })
    return {
      ...input,
      accountId: first.id,
      request,
      attempt: {
        ...input,
        accountId: first.id,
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
  ).resolves.toBe(['Bearer', receipt.accessToken].join(' '))
  const mismatch = await prepare('mismatch')
  consumer.authorize = async () => ({
    ...receipt,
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
  'a %s vault read stops HTTP and WS without reusing a key or trying another account',
  async (kind, message) => {
    const { host, lastCore, vault } = await startServer({
      table: [socketEntry],
      rows: [row('a1'), row('a2')],
    })
    await login(host)
    const s = scope(provider)
    const http = () =>
      trigger(host, 'http.request', {
        ...s,
        request: new Request(`${origin}/v1`, { headers: bearer(provider) }),
      })
    await http()
    await open(host, s)
    const consumer = lastCore()?.consumers.get(provider)
    if (!consumer) throw new Error('missing fixture consumer')
    const original = consumer.authorize.bind(consumer)
    const expected = consumer.routingRows()[0].id
    for (const send of [http, () => open(host, s)]) {
      const calls: string[] = []
      consumer.authorize = async (route, signal) => {
        calls.push(route)
        if (calls.length === 1)
          throw new ClaustrumConsumerError(kind, 'private fixture error')
        return original(route, signal)
      }
      const result = await send().catch((error: Error) => error)
      expect(calls).toEqual([expected])
      expect(result).toBeInstanceOf(Error)
      expect(result).toHaveProperty('message', expect.stringContaining(message))
      expect(result).not.toHaveProperty(
        'message',
        expect.stringContaining('private fixture error'),
      )
    }
    expect(vault.reads).toEqual(['a1', 'a1'])
  },
)
