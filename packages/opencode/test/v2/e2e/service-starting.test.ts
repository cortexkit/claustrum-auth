// The OpenCode 2 readiness race, without timing: a stub server answers the
// first request the way the real host does while its database schema
// bootstrap is still running (`503 {"code":"service_starting"}`), then
// serves. The previous single-attempt call failed on that first answer; the
// retried call reaches the served response. No other status is retried.
import { expect, test } from 'bun:test'
import { fetchWithServiceStartingRetry, isServiceStarting } from './host.ts'

test('only the host bootstrap answer counts as still starting', () => {
  expect(isServiceStarting(503, '{"code":"service_starting"}')).toBe(true)
  expect(isServiceStarting(503, '{"code":"something-else"}')).toBe(false)
  expect(isServiceStarting(503, 'not json')).toBe(false)
  expect(isServiceStarting(500, '{"code":"service_starting"}')).toBe(false)
  expect(isServiceStarting(200, '{"code":"service_starting"}')).toBe(false)
})

test('a single bootstrap answer followed by 200 resolves on retry', async () => {
  let calls = 0
  const server = Bun.serve({
    port: 0,
    hostname: '127.0.0.1',
    fetch() {
      calls += 1
      if (calls === 1)
        return new Response('{"code":"service_starting"}', { status: 503 })
      return new Response('[]', { status: 200 })
    },
  })
  try {
    const url = `http://127.0.0.1:${server.port}/api/credential`
    // What the previous single-attempt call saw: the bootstrap 503.
    const once = await fetch(url, { method: 'GET' })
    const onceText = await once.text()
    expect(once.status).toBe(503)
    expect(isServiceStarting(once.status, onceText)).toBe(true)

    // Replay the race for the retried call: its first attempt meets the
    // same bootstrap answer, and only the retry reaches the served 200.
    calls = 0
    const retried = await fetchWithServiceStartingRetry(
      url,
      { method: 'GET' },
      { intervalMs: 1 },
    )
    expect(retried.status).toBe(200)
    expect(retried.text).toBe('[]')
    expect(calls).toBe(2)
  } finally {
    server.stop(true)
  }
})

test('any other failure is returned at once, without retrying', async () => {
  let calls = 0
  const server = Bun.serve({
    port: 0,
    hostname: '127.0.0.1',
    fetch() {
      calls += 1
      if (calls === 1)
        return new Response('{"code":"something-else"}', { status: 503 })
      return new Response('[]', { status: 200 })
    },
  })
  try {
    const retried = await fetchWithServiceStartingRetry(
      `http://127.0.0.1:${server.port}/api/credential`,
      { method: 'GET' },
      { intervalMs: 1 },
    )
    expect(retried.status).toBe(503)
    expect(calls).toBe(1)
  } finally {
    server.stop(true)
  }
})

test('a bootstrap answer that outlasts the deadline fails with it', async () => {
  let calls = 0
  const server = Bun.serve({
    port: 0,
    hostname: '127.0.0.1',
    fetch() {
      calls += 1
      return new Response('{"code":"service_starting"}', { status: 503 })
    },
  })
  try {
    const retried = await fetchWithServiceStartingRetry(
      `http://127.0.0.1:${server.port}/api/credential`,
      { method: 'GET' },
      { deadlineMs: 200, intervalMs: 25 },
    )
    expect(retried.status).toBe(503)
    expect(isServiceStarting(retried.status, retried.text)).toBe(true)
    expect(calls).toBeGreaterThan(1)
  } finally {
    server.stop(true)
  }
})
