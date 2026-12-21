import { command } from './names.js'

export const vaultProgressMs = 1_000
export const vaultLimitMs = 20_000

export const vaultProgressText = 'Checking the Claustrum vault…'

/** Names the command to run again exactly as the person typed it. */
export function vaultTimeoutText(args = ''): string {
  const again = `${command} ${args.trim()}`.trimEnd()
  return `The Claustrum vault didn't answer in time. Nothing changed. Run ${again} again.`
}

/** Runs a callback after a delay and returns how to cancel it. */
export interface VaultWaitClock {
  schedule(run: () => void, ms: number): () => void
}

const systemClock: VaultWaitClock = {
  schedule(run, ms) {
    const timer = setTimeout(run, ms)
    return () => clearTimeout(timer)
  },
}

/** What a command uses for its waits on the vault. */
export interface VaultWait {
  /**
   * Follows `pending` until the limit passes, then rejects, which ends the
   * command. `pending` itself is never cancelled, so a later command can join
   * the same vault reading.
   */
  for<T>(pending: Promise<T>): Promise<T>
  /**
   * Ends the limited part of the command. Call it before a write, a prompt or
   * the result: it rejects a command whose limit has passed, and otherwise
   * stops both timers so nothing interrupts what follows.
   */
  begin(): void
}

/** For callers whose command has no limit. */
export const unlimitedVaultWait: VaultWait = {
  for: (pending) => pending,
  begin() {},
}

export type VaultWaitShow = (
  text: string,
  level: 'info' | 'error',
) => void | Promise<void>

/**
 * Runs `/claustrum` commands so that waiting on the vault is neither silent
 * nor endless. Both delays count from the start of the command.
 */
export class VaultCommands {
  #clock: VaultWaitClock
  #waiting = new Set<() => void>()

  constructor(clock: VaultWaitClock = systemClock) {
    this.#clock = clock
  }

  async run(
    args: string,
    show: VaultWaitShow,
    work: (wait: VaultWait) => Promise<void>,
  ): Promise<void> {
    let state = 'waiting' as 'waiting' | 'begun' | 'expired' | 'stopped'
    const ended = new Error('claustrum-auth: the command stopped waiting.')
    const limit = Promise.withResolvers<never>()
    // The limit can pass while no wait is following it.
    limit.promise.catch(() => {})
    const timers: (() => void)[] = []
    const clear = () => {
      for (const cancel of timers.splice(0)) cancel()
    }
    const end = (reason: 'expired' | 'stopped') => {
      clear()
      if (state !== 'waiting') return
      state = reason
      limit.reject(ended)
    }
    const check = () => {
      if (state === 'expired' || state === 'stopped') throw ended
    }
    const stop = () => end('stopped')
    this.#waiting.add(stop)
    timers.push(
      this.#clock.schedule(() => {
        // The command goes on even if the host cannot show its progress.
        void (async () => show(vaultProgressText, 'info'))().catch(() => {})
      }, vaultProgressMs),
      this.#clock.schedule(() => end('expired'), vaultLimitMs),
    )
    try {
      await work({
        async for(pending) {
          try {
            return await Promise.race([pending, limit.promise])
          } finally {
            // The limit may have passed just after `pending` settled.
            check()
          }
        },
        begin() {
          check()
          state = 'begun'
          clear()
        },
      })
    } catch (error) {
      if (error !== ended) throw error
      if (state === 'expired') await show(vaultTimeoutText(args), 'error')
    } finally {
      clear()
      this.#waiting.delete(stop)
    }
  }

  /**
   * Ends every command still waiting on the vault, without a message, because
   * the plugin is shutting down. A command past its waits is left to finish.
   */
  stop() {
    for (const stop of this.#waiting) stop()
  }
}
