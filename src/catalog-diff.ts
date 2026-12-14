import type { ToolCatalogItem } from './types'
import { createHash } from 'node:crypto'

// Snapshot the catalog, not the inactive subset: activating an entry does not
// remove it. Keep neither executable definitions nor a copy of each full schema.
export function catalogSnapshot(catalog: readonly ToolCatalogItem[]): Map<string, string> {
  return new Map(catalog.map((entry) => {
    const tools = entry.tools.map(({ name, description, parameters }) => [name, description, parameters])
    const metadata = JSON.stringify([entry.name, entry.description, tools], (_key, value) => {
      if (value && typeof value === 'object' && !Array.isArray(value))
        return Object.fromEntries(Object.keys(value).sort().map(key => [key, value[key]]))
      return value
    })
    return [entry.identifier, createHash('sha256').update(metadata).digest('base64')]
  }))
}

export function catalogDiff(previous: ReadonlyMap<string, string>, current: ReadonlyMap<string, string>): string {
  const added: string[] = []
  const removed: string[] = []
  const changed: string[] = []
  for (const [id, signature] of current) {
    if (!previous.has(id))
      added.push(id)
    else if (previous.get(id) !== signature)
      changed.push(id)
  }
  for (const id of previous.keys()) {
    if (!current.has(id))
      removed.push(id)
  }

  const parts = []
  if (added.length)
    parts.push(`added: ${added.join(', ')}`)
  if (removed.length)
    parts.push(`removed: ${removed.join(', ')}`)
  if (changed.length)
    parts.push(`changed: ${changed.join(', ')}`)
  return parts.length ? `Tool catalog changes - ${parts.join('; ')}.` : ''
}
