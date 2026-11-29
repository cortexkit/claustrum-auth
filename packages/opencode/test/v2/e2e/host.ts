// Process handling for the real OpenCode 2 tests, adapted from common-auth's
// placement harness (test/opencode2/e2e/host-process.ts there): spawning the
// CLI, launching npm's Windows batch shims through cmd.exe with fixed
// arguments, and stopping a whole process tree.
//
// On Windows npm's `opencode2.cmd` starts the native executable as a child of
// cmd.exe, and Bun's `kill()` ends only cmd.exe; the orphan keeps the output
// pipes and the test profile open. Track descendants before their parents
// exit; taskkill cannot reconstruct the tree from an already-exited root.
// Every wait is bounded, so a process that outlives its stop fails the
// scenario with a report instead of hanging it.
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync } from 'node:fs'
import { createServer } from 'node:net'
import path from 'node:path'
import { WindowsProcessTree } from './windows-processes.ts'

export const isWindows = process.platform === 'win32'

/** Prefer native executables and Windows batch shims over npm's POSIX shims. */
export function executable(file: string) {
  const candidates = isWindows
    ? ['.exe', '.cmd', '.bat', ''].map((suffix) => file + suffix)
    : [file]
  return candidates.find((candidate) => existsSync(candidate))
}

/** Only fixed harness arguments are admitted to cmd.exe, never shell syntax. */
export function launch(file: string, args: string[]): [string, ...string[]] {
  if (!isWindows || !/\.(cmd|bat)$/i.test(file)) return [file, ...args]
  if ([file, ...args].some((value) => /["%!\r\n]/.test(value)))
    throw new Error('Unsafe batch launcher argument')
  return [
    'cmd.exe',
    '/d',
    '/s',
    '/c',
    `""${file}" ${args.map((arg) => `"${arg}"`).join(' ')}"`,
  ]
}

export interface HostProcess {
  readonly name: string
  readonly child: Bun.Subprocess<'ignore', 'pipe', 'pipe'>
  readonly stdout: string[]
  readonly stderr: string[]
  readonly drained: Promise<void>
  readonly tree?: WindowsProcessTree
  outputClosed: boolean
}

async function collect(
  stream: ReadableStream<Uint8Array> | null | undefined,
  into: string[],
) {
  if (!stream) return
  const decoder = new TextDecoder()
  for await (const chunk of stream)
    into.push(decoder.decode(chunk, { stream: true }))
}

export function spawnHost(
  name: string,
  argv: [string, ...string[]],
  options: { cwd: string; env: Record<string, string> },
): HostProcess {
  const started = Date.now()
  const child = Bun.spawn(argv, {
    cwd: options.cwd,
    env: options.env,
    stdin: 'ignore',
    stdout: 'pipe',
    stderr: 'pipe',
    // Arguments reach cmd.exe exactly as the launcher quoted them.
    windowsVerbatimArguments: true,
  })
  const stdout: string[] = []
  const stderr: string[] = []
  const host: HostProcess = {
    name,
    child,
    stdout,
    stderr,
    tree: isWindows
      ? new WindowsProcessTree(
          child.pid,
          undefined,
          started,
          () => child.exitCode === null && child.signalCode === null,
        )
      : undefined,
    outputClosed: false,
    drained: Promise.all([
      collect(child.stdout, stdout),
      collect(child.stderr, stderr),
    ]).then(
      () => {
        host.outputClosed = true
      },
      () => {
        host.outputClosed = true
      },
    ),
  }
  host.tree?.start()
  return host
}

/** Resolves true when `pending` settles within `ms`, false otherwise. */
export async function within(pending: Promise<unknown>, ms: number) {
  let timer: ReturnType<typeof setTimeout> | undefined
  const expired = new Promise<false>((resolve) => {
    timer = setTimeout(() => resolve(false), ms)
  })
  try {
    return await Promise.race([pending.then(() => true as const), expired])
  } finally {
    clearTimeout(timer)
  }
}

export function killTree(pid: number) {
  if (isWindows) {
    spawnSync('taskkill', ['/pid', String(pid), '/T', '/F'], {
      encoding: 'utf8',
      timeout: 30_000,
      windowsHide: true,
    })
    return
  }
  try {
    process.kill(pid, 'SIGKILL')
  } catch {}
}

/** Stops the host and waits, within bounds, for it to exit and close output. */
export async function stopHost(host: HostProcess) {
  const { child } = host
  const problems: string[] = []
  if (host.tree)
    problems.push(
      ...(await host.tree.stop(killTree)).map(
        (problem) => `${host.name}: ${problem}`,
      ),
    )
  if (child.exitCode === null && child.signalCode === null) {
    if (isWindows) killTree(child.pid)
    else {
      child.kill('SIGTERM')
      if (!(await within(child.exited, 10_000))) child.kill('SIGKILL')
    }
  }
  if (!(await within(child.exited, 15_000)))
    problems.push(`${host.name} (pid ${child.pid}) did not exit`)
  if (!(await within(host.drained, 5_000)))
    problems.push(
      `${host.name} exited but a process it started holds its output`,
    )
  return problems
}

export function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const probe = createServer()
    probe.once('error', reject)
    probe.listen(0, '127.0.0.1', () => {
      const address = probe.address()
      const port = typeof address === 'object' && address ? address.port : 0
      probe.close(() => resolve(port))
    })
  })
}

/**
 * How long an API call keeps retrying the host's "still starting" answer
 * before failing with the last response. OpenCode 2 accepts connections
 * before its database schema bootstrap finishes, and calls made in that
 * window get `503 {"code":"service_starting"}`. The `start()` probe only
 * waits for HTTP, so each API call retries that one answer until the host
 * really serves.
 */
export const SERVICE_STARTING_RETRY_MS = 15_000

/** Pause between "still starting" retries, short enough to notice readiness. */
export const SERVICE_STARTING_RETRY_INTERVAL_MS = 200

/**
 * Whether this response is the host's bootstrap answer, the only one the
 * harness retries. Any other status, including a 503 carrying another code,
 * is returned to the caller at once.
 */
export function isServiceStarting(status: number, bodyText: string): boolean {
  if (status !== 503) return false
  try {
    const parsed = JSON.parse(bodyText) as {
      code?: unknown
      error?: { code?: unknown }
    }
    return (
      parsed?.code === 'service_starting' ||
      parsed?.error?.code === 'service_starting'
    )
  } catch {
    return false
  }
}

/**
 * Fetches once, retrying only the host's bootstrap answer until the
 * deadline, then returns the last response for the caller to report.
 * Each attempt carries its own timeout, so one hanging request aborts
 * instead of hanging the whole call, and the time left still retries.
 */
export async function fetchWithServiceStartingRetry(
  url: string,
  init: Omit<RequestInit, 'signal'> & { timeoutMs?: number },
  options: { deadlineMs?: number; intervalMs?: number } = {},
): Promise<{ status: number; text: string }> {
  const deadlineMs = options.deadlineMs ?? SERVICE_STARTING_RETRY_MS
  const intervalMs = options.intervalMs ?? SERVICE_STARTING_RETRY_INTERVAL_MS
  const { timeoutMs = 10_000, ...requestInit } = init
  const deadline = Date.now() + deadlineMs
  let last = { status: 0, text: '' }
  for (;;) {
    const response = await fetch(url, {
      ...requestInit,
      signal: AbortSignal.timeout(timeoutMs),
    })
    const text = await response.text()
    last = { status: response.status, text }
    if (!isServiceStarting(response.status, text)) return last
    if (Date.now() >= deadline) return last
    await Bun.sleep(intervalMs)
  }
}

/**
 * An environment whose every home, config, data, state, cache and temp root
 * is inside `root`, on every OS: `HOME` for macOS and Linux, `USERPROFILE`,
 * `APPDATA` and `LOCALAPPDATA` for Windows. Anything that is not loopback goes
 * to a dead proxy, so a misrouted request fails instead of leaving the machine.
 */
export function isolatedEnv(root: string, extra: Record<string, string> = {}) {
  const dirs = {
    HOME: path.join(root, 'home'),
    USERPROFILE: path.join(root, 'home'),
    APPDATA: path.join(root, 'appdata'),
    LOCALAPPDATA: path.join(root, 'localappdata'),
    XDG_CONFIG_HOME: path.join(root, 'xdg-config'),
    XDG_DATA_HOME: path.join(root, 'xdg-data'),
    XDG_STATE_HOME: path.join(root, 'xdg-state'),
    XDG_CACHE_HOME: path.join(root, 'xdg-cache'),
    TMPDIR: path.join(root, 'tmp'),
    TMP: path.join(root, 'tmp'),
    TEMP: path.join(root, 'tmp'),
  }
  for (const dir of Object.values(dirs)) mkdirSync(dir, { recursive: true })
  return {
    PATH: process.env.PATH ?? '',
    ...(isWindows
      ? { SystemRoot: process.env.SystemRoot ?? 'C:\\Windows' }
      : {}),
    ...dirs,
    HTTP_PROXY: 'http://127.0.0.1:9',
    HTTPS_PROXY: 'http://127.0.0.1:9',
    http_proxy: 'http://127.0.0.1:9',
    https_proxy: 'http://127.0.0.1:9',
    NO_PROXY: '127.0.0.1,localhost',
    no_proxy: '127.0.0.1,localhost',
    ...extra,
  }
}
