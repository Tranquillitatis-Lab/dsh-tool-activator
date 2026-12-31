import { describe, expect, it } from 'vitest'
import { loadToolSdkRenderers } from './sdk-render'

describe('pTC SDK renderer discovery', () => {
  it('finds the TypeScript renderer exposed by DSH 0.4', async () => {
    const renderers = await loadToolSdkRenderers()
    expect(typeof renderers.renderToolsSdk).toBe('function')
    const sdk = renderers.renderToolsSdk([{
      name: 'echo_tool',
      description: 'Echo text back.',
      parameters: {
        type: 'object',
        properties: { text: { type: 'string' } },
        required: ['text'],
        additionalProperties: false,
      },
      output: { type: 'string' },
    }])
    expect(sdk).toContain('echo_tool')
    expect(sdk).toContain('Echo text back.')
  })
})
