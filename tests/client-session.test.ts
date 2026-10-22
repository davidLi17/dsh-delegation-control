// @vitest-environment jsdom
import { createRequire } from 'node:module'
import { readFileSync } from 'node:fs'
import vm from 'node:vm'
import { act, createElement } from 'react'
import type { ReactElement } from 'react'
import { createRoot } from 'react-dom/client'
import { expect, it, vi } from 'vitest'

it('uses the sessionId supplied by the DSH slot for every header action', async () => {
  const require = createRequire(import.meta.url)
  let entry: { factory(require: NodeRequire): { Control: typeof import('../src/client.js').Control } } | undefined
  let menu: { onSelect(id: string): void; anchor: ReactElement } | undefined
  vm.runInNewContext(readFileSync(require.resolve('../lib/client.js'), 'utf8'), {
    window: { __ModuleLoader__: { load(value: typeof entry) { entry = value } } },
    AbortController,
  })
  const client = entry!.factory(((name: string) => {
    if (name === '@deepseek-ai/dsh-client-ui-primitives') return {
      Menu: (props: typeof menu) => { menu = props; return props!.anchor },
      Button: (props: Record<string, unknown>) => createElement('button', props),
      Toast: () => null,
    }
    if (name === '@deepseek-ai/dsh-client-store') return {}
    return require(name)
  }) as NodeRequire)
  const id = 'session-from-slot'
  const read = vi.fn(async () => {})
  const change = vi.fn(async () => {})
  const stop = vi.fn(async () => {})
  // DSH's session snapshot exposes sessionId, never id.
  const useSession = vi.fn(selector => selector({ sessionId: id }))
  const state = { views: { [id]: { ownerSessionId: id, mode: 'auto', revision: 3 } }, busy: [] }
  const root = createRoot(document.createElement('div'))
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })
  try {
    await act(async () => root.render(createElement(client.Control, {
      sessionId: id, useSession,
      useDelegationUi: (selector: (state: unknown) => unknown) => selector(state),
      read, change, stop, t: (key: string) => key,
    })))
    expect(read).toHaveBeenCalledWith(id)
    expect(useSession).not.toHaveBeenCalled()
    await act(async () => menu!.onSelect('retry'))
    expect(read).toHaveBeenLastCalledWith(id)
    await act(async () => menu!.onSelect('confirm'))
    expect(change).toHaveBeenCalledWith(id, 'confirm', 3)
    await act(async () => menu!.onSelect('stop'))
    expect(stop).toHaveBeenCalledWith(id)
  } finally {
    await act(async () => root.unmount())
    Reflect.deleteProperty(globalThis, 'IS_REACT_ACT_ENVIRONMENT')
  }
})
