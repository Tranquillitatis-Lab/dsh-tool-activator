/**
 * PTC-root helpers: the host's `tools:sdk` section is the only model-facing
 * declaration of the program bindings a PTC root offers. DSH 0.4.1 adds
 * `ctx.tools.getRegistration()` for the full definitions; the 0.4.0 baseline
 * still needs the names and a way to filter the SDK text itself.
 */

interface PtcSdkMember {
  key: string
  text: string
  description?: string
}

/** Binding names and their JSDoc descriptions parsed from one `tools:sdk` section. */
export interface PtcSdkBindings {
  names: string[]
  descriptions: ReadonlyMap<string, string>
}

function bracesDelta(line: string): number {
  let delta = 0
  let quote: string | undefined
  let inBlockComment = false
  for (let i = 0; i < line.length; i++) {
    const ch = line[i]!
    const next = line[i + 1]
    if (inBlockComment) {
      if (ch === '*' && next === '/') {
        inBlockComment = false
        i++
      }
      continue
    }
    if (quote !== undefined) {
      if (ch === '\\')
        i++
      else if (ch === quote)
        quote = undefined
      continue
    }
    if (ch === '/' && next === '/')
      break
    if (ch === '/' && next === '*') {
      inBlockComment = true
      i++
      continue
    }
    if (ch === '"' || ch === '\'' || ch === '`') {
      quote = ch
      continue
    }
    if (ch === '{')
      delta++
    else if (ch === '}')
      delta--
  }
  return delta
}

function memberKey(line: string): string | undefined {
  const trimmed = line.startsWith('  ') ? line.slice(2) : undefined
  if (trimmed === undefined)
    return undefined
  if (trimmed.startsWith('"')) {
    const match = /^"((?:[^"\\]|\\.)*)"\??:/u.exec(trimmed)
    if (!match)
      return undefined
    try {
      return JSON.parse(`"${match[1]}"`) as string
    }
    catch {
      return undefined
    }
  }
  const match = /^([A-Za-z_$][\w$]*)\??:/u.exec(trimmed)
  return match?.[1]
}

function memberDescription(lines: readonly string[]): string | undefined {
  const docs: string[] = []
  for (const line of lines) {
    const trimmed = line.trim()
    if (!trimmed.startsWith('/**') || !trimmed.endsWith('*/'))
      continue
    const content = trimmed.slice(3, -2).trim()
    if (content)
      docs.push(content.replaceAll('*\\/', '*/'))
  }
  return docs.length > 0 ? docs.join(' ') : undefined
}

function interfaceRange(text: string, name: string): { bodyStart: number, bodyEnd: number, closeEnd: number } | undefined {
  const marker = `interface ${name} {`
  const open = text.indexOf(marker)
  if (open === -1)
    return undefined
  const bodyStart = open + marker.length
  let offset = bodyStart + (text[bodyStart] === '\n' ? 1 : 0)
  while (offset <= text.length) {
    const lineEnd = text.indexOf('\n', offset)
    const end = lineEnd === -1 ? text.length : lineEnd
    const line = text.slice(offset, end)
    if (line === '}') {
      return { bodyStart, bodyEnd: lineEnd === -1 ? text.length : lineEnd, closeEnd: end }
    }
    if (lineEnd === -1)
      break
    offset = lineEnd + 1
  }
  return undefined
}

function parseMembers(body: string): PtcSdkMember[] {
  const members: PtcSdkMember[] = []
  let depth = 0
  let current: { key: string, lines: string[], description?: string } | undefined
  let docs: string[] = []
  for (const line of body.split('\n')) {
    if (depth === 0) {
      if (line.trimStart().startsWith('/**')) {
        docs.push(line)
        continue
      }
      const key = memberKey(line)
      if (key !== undefined) {
        const lines = [...docs, line]
        const description = memberDescription(docs)
        docs = []
        current = { key, lines, ...(description === undefined ? {} : { description }) }
        depth += bracesDelta(line)
        if (depth === 0) {
          members.push({ key, text: lines.join('\n'), ...(description === undefined ? {} : { description }) })
          current = undefined
        }
        continue
      }
      docs = []
      continue
    }
    if (current === undefined)
      continue
    current.lines.push(line)
    depth += bracesDelta(line)
    if (depth === 0) {
      members.push({ key: current.key, text: current.lines.join('\n'), ...(current.description === undefined ? {} : { description: current.description }) })
      current = undefined
    }
  }
  return members
}

/** Parse the binding names and descriptions from one host-rendered `tools:sdk` section. */
export function parsePtcSdkBindings(text: string): PtcSdkBindings {
  const names: string[] = []
  const descriptions = new Map<string, string>()
  for (const interfaceName of ['ToolArgsMap', 'ToolOutputMap']) {
    const range = interfaceRange(text, interfaceName)
    if (range === undefined)
      continue
    for (const member of parseMembers(text.slice(range.bodyStart, range.bodyEnd))) {
      if (!names.includes(member.key))
        names.push(member.key)
      if (member.description !== undefined && !descriptions.has(member.key))
        descriptions.set(member.key, member.description)
    }
  }
  for (const block of oldSdkBlocks(text)) {
    if (!names.includes(block.name))
      names.push(block.name)
    if (block.description !== undefined && !descriptions.has(block.name))
      descriptions.set(block.name, block.description)
  }
  return { names, descriptions }
}

interface OldSdkBlock {
  name: string
  description?: string
  start: number
  end: number
}

function oldSdkBlocks(text: string): OldSdkBlock[] {
  const blocks: OldSdkBlock[] = []
  const lines = text.split('\n')
  let offset = 0
  let i = 0
  while (i < lines.length) {
    const line = lines[i]!
    const match = /^Available `run_code` tool `(.+)`:$/u.exec(line)
    if (!match) {
      offset += line.length + 1
      i++
      continue
    }
    const start = offset
    const name = match[1]!.replaceAll('\\`', '`')
    const description: string[] = []
    i++
    offset += line.length + 1
    while (i < lines.length && lines[i] !== '```ts') {
      const descriptionLine = lines[i]!.trim()
      if (descriptionLine.length > 0)
        description.push(descriptionLine)
      offset += lines[i]!.length + 1
      i++
    }
    while (i < lines.length) {
      const closing = lines[i] === '```'
      offset += lines[i]!.length + 1
      i++
      if (closing)
        break
    }
    blocks.push({
      name,
      start,
      end: Math.min(offset, text.length),
      ...(description.length > 0 ? { description: description.join(' ') } : {}),
    })
  }
  return blocks
}

function filterOldSdkBlocks(text: string, enabled: ReadonlySet<string>): string {
  const blocks = oldSdkBlocks(text)
  if (blocks.length === 0 || blocks.every(block => enabled.has(block.name)))
    return text
  let result = ''
  let cursor = 0
  for (const block of blocks) {
    if (enabled.has(block.name))
      continue
    result += text.slice(cursor, block.start)
    cursor = block.end
  }
  return result + text.slice(cursor)
}

function filterInterface(text: string, name: string, enabled: ReadonlySet<string>): { text: string, changed: boolean } {
  const range = interfaceRange(text, name)
  if (range === undefined)
    return { text, changed: false }
  const members = parseMembers(text.slice(range.bodyStart, range.bodyEnd))
  const kept = members.filter(member => enabled.has(member.key))
  if (kept.length === members.length)
    return { text, changed: false }
  const body = kept.length > 0 ? `\n${kept.map(member => member.text).join('\n')}\n` : '\n'
  const start = text.lastIndexOf('interface ', range.bodyStart)
  const openLineEnd = text.indexOf('\n', range.bodyStart)
  const marker = text.slice(start, openLineEnd === -1 ? range.bodyStart : openLineEnd)
  const replaced = `${marker}${body}}`
  return { text: text.slice(0, start) + replaced + text.slice(range.closeEnd), changed: true }
}

/**
 * Keep only the declarations of enabled bindings in a host-rendered SDK.
 *
 * This is the 0.4.0-rc.1 fallback: the host already rendered the exact type
 * text, and this removes the inactive members without inventing a schema.
 */
export function filterPtcSdkText(text: string, enabled: ReadonlySet<string>): string {
  let filtered = filterOldSdkBlocks(text, enabled)
  for (const name of ['ToolArgsMap', 'ToolOutputMap'])
    filtered = filterInterface(filtered, name, enabled).text
  return filtered
}
