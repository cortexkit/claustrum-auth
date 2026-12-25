import type { Provider } from '@earendil-works/pi-ai'
import type { streamSimple } from '@earendil-works/pi-ai/compat'

type StreamSimple = typeof streamSimple

/** Pi's registry with nothing registered, for a test that keeps its own record. */
export const emptyRegistry = {
  getProvider: () => undefined,
  getRegisteredProviderConfig: () => undefined,
  getRegisteredNativeProvider: () => undefined,
}

/**
 * The part of Pi's registry the extension registers providers through, for
 * tests that call the registered stream themselves. As in Pi, settings and a
 * whole provider replace each other.
 */
export function fakeRegistry(getAll: () => unknown[]) {
  let settings: { streamSimple: StreamSimple } | undefined
  let whole: Provider | undefined
  return {
    /** The stream Pi would call for a model on the provider's main api. */
    streamSimple: () => (whole ?? settings)?.streamSimple as StreamSimple,
    pi: {
      registerProvider(
        provider: string | Provider,
        value?: { streamSimple: StreamSimple },
      ) {
        settings = typeof provider === 'string' ? value : undefined
        whole = typeof provider === 'string' ? undefined : provider
      },
      unregisterProvider() {
        settings = undefined
        whole = undefined
      },
    },
    modelRegistry: {
      getAll,
      refresh: async () => {},
      getProvider: () =>
        whole ??
        (settings && {
          stream: settings.streamSimple,
          streamSimple: settings.streamSimple,
        }),
      getRegisteredProviderConfig: () => settings,
      getRegisteredNativeProvider: () => whole,
    },
  }
}
