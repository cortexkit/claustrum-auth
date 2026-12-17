import type { ProviderEntry } from '@cortexkit/claustrum-auth-core'

type Flags = Partial<
  Record<'text' | 'audio' | 'image' | 'video' | 'pdf', boolean>
>
// The fields of OpenCode 1's resolved model that its config schema can carry.
interface CatalogModel {
  name?: string
  family?: string
  release_date?: string
  status?: string
  api?: { id?: string; npm?: string }
  capabilities?: {
    temperature?: boolean
    reasoning?: boolean
    attachment?: boolean
    toolcall?: boolean
    input?: Flags
    output?: Flags
    interleaved?: unknown
  }
  cost?: {
    input?: number
    output?: number
    cache?: { read?: number; write?: number }
  }
  limit?: { context?: number; input?: number; output?: number }
  options?: Record<string, unknown>
  headers?: Record<string, string>
}

const modalities = (flags: Flags | undefined) =>
  (['text', 'audio', 'image', 'video', 'pdf'] as const).filter(
    (name) => flags?.[name] === true,
  )

const isModel = (value: unknown): value is CatalogModel =>
  typeof value === 'object' && value !== null

/**
 * The driver package and config models of a mirrored provider. The driver is
 * the one most of the host's own provider's models use (its native driver);
 * only models on it are copied, minus the ids the entry skips, written in
 * OpenCode 1's config schema so the host resolves them like its catalog
 * models. Limits, costs and modalities come from the host's catalog. A model
 * on another driver could send the key elsewhere, which the entry's placement
 * would refuse anyway.
 */
export function mirroredModels(
  entry: ProviderEntry,
  models: Readonly<Record<string, unknown>>,
): { npm?: string; models: Record<string, Record<string, unknown>> } {
  const counts = new Map<string, number>()
  for (const value of Object.values(models)) {
    const npm = isModel(value) ? value.api?.npm : undefined
    if (npm) counts.set(npm, (counts.get(npm) ?? 0) + 1)
  }
  const npm = [...counts].sort((a, b) => b[1] - a[1])[0]?.[0]
  const skip = entry.mirror?.skipPrefixes ?? []
  const result: Record<string, Record<string, unknown>> = {}
  if (!npm || !entry.mirror) return { models: result }
  for (const [id, model] of Object.entries(models)) {
    if (skip.some((prefix) => id.startsWith(prefix))) continue
    if (!isModel(model) || model.api?.npm !== npm) continue
    const caps = model.capabilities ?? {}
    result[id] = {
      ...(model.api?.id && model.api.id !== id ? { id: model.api.id } : {}),
      ...(model.name ? { name: model.name } : {}),
      ...(model.family ? { family: model.family } : {}),
      ...(model.release_date ? { release_date: model.release_date } : {}),
      ...(model.status ? { status: model.status } : {}),
      temperature: caps.temperature ?? false,
      reasoning: caps.reasoning ?? false,
      attachment: caps.attachment ?? false,
      tool_call: caps.toolcall ?? true,
      ...(caps.interleaved ? { interleaved: caps.interleaved } : {}),
      modalities: {
        input: modalities(caps.input),
        output: modalities(caps.output),
      },
      cost: {
        input: model.cost?.input ?? 0,
        output: model.cost?.output ?? 0,
        cache_read: model.cost?.cache?.read ?? 0,
        cache_write: model.cost?.cache?.write ?? 0,
      },
      limit: {
        context: model.limit?.context ?? 0,
        ...(model.limit?.input !== undefined
          ? { input: model.limit.input }
          : {}),
        output: model.limit?.output ?? 0,
      },
      ...(model.options && Object.keys(model.options).length
        ? { options: model.options }
        : {}),
      ...(model.headers && Object.keys(model.headers).length
        ? { headers: model.headers }
        : {}),
    }
  }
  return { npm, models: result }
}
