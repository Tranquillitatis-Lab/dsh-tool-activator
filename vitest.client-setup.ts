/* eslint-disable antfu/no-top-level-await, perfectionist/sort-imports */
import type * as JsxRuntimeModule from 'react/jsx-runtime'
import type * as ReactDomClientModule from 'react-dom/client'
import type * as ReactDomModule from 'react-dom'
import type * as ReactModule from 'react'
import type * as CordisModule from '@deepseek-ai/cordis'
import type * as SlotsModule from '@deepseek-ai/dsh-client-ui-slots'
import type * as SlotsClientModule from '@deepseek-ai/dsh-client-ui-slots/client'

/**
 * The official client bundles register themselves through `window.__ModuleLoader__`
 * at import time, so the loader and its module map must exist before any test
 * module graph loads. A bundle's factory returns the CommonJS-style exports the
 * renderer resolves through the same loader, so those exports are recorded under
 * the bundle id and served back to later requires.
 */
const modules: Record<string, unknown> = {}
const bundles = new Map<string, unknown>()

Object.defineProperty(window, '__ModuleLoader__', {
  configurable: true,
  value: {
    load(definition: { id: string, factory: (require: (id: string) => unknown) => unknown }): void {
      const exports = definition.factory((id) => {
        if (bundles.has(id))
          return bundles.get(id)
        if (!(id in modules))
          throw new Error(`Unexpected browser module dependency: ${id}`)
        return modules[id]
      })
      bundles.set(definition.id, exports)
      ;(globalThis as Record<string, unknown>).__testRendererModule = exports
    },
  },
})

const [react, reactDom, reactDomClient, jsxRuntime, cordis] = await Promise.all([
  import('react') as Promise<typeof ReactModule>,
  import('react-dom') as Promise<typeof ReactDomModule>,
  import('react-dom/client') as Promise<typeof ReactDomClientModule>,
  import('react/jsx-runtime') as Promise<typeof JsxRuntimeModule>,
  import('@deepseek-ai/cordis') as Promise<typeof CordisModule>,
])
Object.assign(modules, {
  'react': react,
  'react-dom': reactDom,
  'react-dom/client': reactDomClient,
  'react/jsx-runtime': jsxRuntime,
  '@deepseek-ai/cordis': cordis,
})

const [slots] = await Promise.all([
  import('@deepseek-ai/dsh-client-ui-slots') as Promise<typeof SlotsModule>,
])
modules['@deepseek-ai/dsh-client-ui-slots'] = slots
// Importing the client bundle runs its loader call; its exports are what the
// renderer requires under the same package specifier.
await (import('@deepseek-ai/dsh-client-ui-slots/client') as Promise<typeof SlotsClientModule>)
modules['@deepseek-ai/dsh-client-ui-slots/client'] = (globalThis as Record<string, unknown>).__testRendererModule
