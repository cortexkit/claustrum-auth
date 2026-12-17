import { posix } from 'node:path'
import type { ProviderEntry } from '@cortexkit/claustrum-auth-core'
import type { ProviderEditor } from '@opencode/plugin/promise/provider'

type Editor = Pick<ProviderEditor, 'get' | 'add'>

/**
 * Adds a provider no OpenCode 2 catalog carries next to the
 * host's provider it mirrors: that provider's models minus the skipped ids,
 * the entry's base URL, and its own integration, so the host keeps its
 * credential apart from the mirrored provider's. Nothing is added when the
 * host lacks the mirrored provider or any model to copy, or when the id is
 * already taken.
 *
 * Copy only models from the package used for the provider's language-model
 * API (or its catalog alias), not other APIs such as image generation.
 */
export function addMirror(editor: Editor, entry: ProviderEntry): boolean {
  const id = entry.hosts.opencode2
  const mirror = entry.mirror
  if (!id || !mirror || editor.get(id)) return false
  const source = editor.get(mirror.provider)
  const sourcePackage = source?.provider.package
  if (!source || !sourcePackage) return false
  // npm subpath specifiers use forward slashes on every host.
  const nativePackage =
    mirror.provider === 'google'
      ? generateContentPackage(sourcePackage)
      : posix.join('@opencode', 'ai', 'providers', mirror.provider)
  const alias =
    mirror.provider === 'openai'
      ? posix.join(nativePackage, 'responses')
      : mirror.provider === 'google'
        ? posix.join(nativePackage, 'interactions')
        : undefined
  const skip = mirror.skipPrefixes ?? []
  const models = [...source.models.values()].filter((model) => {
    const pkg = model.package ?? sourcePackage
    return (
      (pkg === nativePackage || pkg === alias) &&
      !skip.some(
        (prefix) =>
          model.id.startsWith(prefix) || model.modelID.startsWith(prefix),
      )
    )
  })
  if (!models.length) return false
  // `canonical` would name the mirrored provider to the driver, and an
  // `experimental.identity` would sign requests with its token instead of
  // this provider's own credential.
  const info: Record<string, unknown> = { ...source.provider }
  delete info.canonical
  delete info.experimental
  const withBase = <T extends { settings?: unknown }>(value: T): T =>
    value.settings !== undefined &&
    typeof value.settings === 'object' &&
    value.settings !== null &&
    'baseURL' in value.settings
      ? { ...value, settings: { ...value.settings, baseURL: mirror.baseURL } }
      : value
  type Added = Parameters<Editor['add']>[0]
  editor.add({
    info: {
      ...info,
      id,
      integrationID: id,
      name: mirror.name,
      package: nativePackage,
      settings: { ...source.provider.settings, baseURL: mirror.baseURL },
    } as unknown as Added['info'],
    models: models.map((model) =>
      withBase({
        ...model,
        providerID: id as typeof model.providerID,
        package: nativePackage,
      }),
    ),
  })
  return true
}

// The driver's generateContent entrypoint: its Interactions entrypoint is the
// same package path with `/interactions` appended.
function generateContentPackage(name: string) {
  return name.replace(/\/interactions$/u, '')
}
