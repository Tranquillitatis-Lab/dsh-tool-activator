import { readFile } from 'node:fs/promises'
import { describe, expect, it } from 'vitest'
import * as client from '../src/client/index'
import * as host from '../src/index'

const root = new URL('../', import.meta.url)

describe('source distribution contracts', () => {
  it('exports the host configuration and lifecycle without generated artifacts', () => {
    expect(Object.keys(host).sort()).toEqual(['Config', 'apply', 'inject', 'name'])
    expect(host.inject).toEqual(['tools', 'systemPrompt', 'agents', 'sessionProjections'])
    expect(host.name).toBe('tool-activator')
    expect(host.Config({}).get().basicTools).toEqual(['read', 'glob', 'grep', 'write', 'edit', 'skill', 'ask_user_question', 'todo_write'])
  })

  it('exports only the official client lifecycle and service dependencies', () => {
    expect(Object.keys(client).sort()).toEqual(['apply', 'inject'])
    expect(client.inject).toEqual(['slots', 'connection'])
  })

  it('declares the requested repository, minimum core, icon, and client owners', async () => {
    const manifest = JSON.parse(await readFile(new URL('package.json', root), 'utf8'))
    expect(manifest.name).toBe('dsh-tool-activator')
    expect(manifest.repository.url).toBe('git+https://github.com/Tranquillitatis-Lab/dsh-tool-activator.git')
    expect(manifest.peerDependencies['@deepseek-ai/dsh']).toBe('^0.4.0-rc.1')
    expect(manifest.engines.dsh).toBe('^0.4.0-rc.1')
    expect(manifest.engines.node).toBe('^24.22.3 || >=26.13.1')
    expect(manifest.icon).toBe('./icon.svg')
    expect(manifest.exports['./icon']).toBe('./icon.svg')
    expect(manifest.dsh.client.inject).toEqual([
      '@deepseek-ai/dsh-api-remotes',
      '@deepseek-ai/dsh-client-ui-renderer',
      '@deepseek-ai/dsh-client-ui-plugin-manager',
    ])
    expect(manifest.scripts.test).toBe('vitest run')
    expect(manifest.files).not.toContain('source')
  })

  it('declares installable dependencies with real versions instead of catalog protocols', async () => {
    // pnpm only rewrites catalog: specifiers during publish; a Git-source
    // install reads package.json directly and fails to resolve catalog:.
    const manifest = JSON.parse(await readFile(new URL('package.json', root), 'utf8'))
    const dependencyFields = ['dependencies', 'devDependencies', 'peerDependencies', 'optionalDependencies']
    const catalogSpecifiers = dependencyFields.flatMap(field =>
      Object.entries(manifest[field] ?? {})
        .filter(([, specifier]) => typeof specifier === 'string' && specifier.startsWith('catalog:'))
        .map(([name]) => `${field}.${name}`),
    )
    expect(catalogSpecifiers).toEqual([])
  })

  it('styles itself with one owned style tag instead of a CSS-in-JS runtime', async () => {
    // The platform records an owned `<style data-plugin-css>` tag per client
    // bundle; a runtime CSS library would drag the plugin into the host
    // application's styling stack, which a standalone plugin must not do.
    const styles = await readFile(new URL('src/client/styles.ts', root), 'utf8')
    expect(styles).toContain('document.createElement(\'style\')')
    expect(styles).toContain('tag.dataset.pluginCss = STYLE_TAG_ID')
    expect(styles).not.toMatch(/from 'css-render'|from "css-render"/u)
    const manifest = JSON.parse(await readFile(new URL('package.json', root), 'utf8'))
    expect(manifest.devDependencies).not.toHaveProperty('css-render')
  })

  it('shares the official row identity and a local safe SVG', async () => {
    const patch = await readFile(new URL('cordis.patch.yml', root), 'utf8')
    expect(patch).toMatch(/^- insert:\r?\n {4}- id: tool-activator\r?\n {6}name: dsh-tool-activator\r?\n$/u)
    const icon = await readFile(new URL('icon.svg', root), 'utf8')
    expect(icon).toMatch(/^<svg /u)
    expect(icon).toContain('<path ')
    expect(icon.replace('xmlns="http://www.w3.org/2000/svg"', '')).not.toMatch(/<script|https?:|onload=|href=/iu)
  })
})
