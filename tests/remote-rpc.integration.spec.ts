import { createRequire } from 'node:module'
import { readFileSync } from 'node:fs'
import vm from 'node:vm'
import { randomUUID } from 'node:crypto'
import { Context, Service } from '@deepseek-ai/cordis'
import AgentRegistry from '@deepseek-ai/dsh-agent'
import SessionStore, { SessionId } from '@deepseek-ai/dsh-session'
import Projections from '@deepseek-ai/dsh-session-projection'
import type { SubagentResult } from '@deepseek-ai/dsh-subagent'
import TypertRegistry from '@deepseek-ai/dsh-typert-registry'
import TypertGateway from '@deepseek-ai/dsh-api-gateway'
import RemoteAccess from '@deepseek-ai/dsh-api-remote-access'
import { Peer } from '@deepseek-ai/dsh-client-connection'
import type { ConnectionRpcHandler, PeerScope } from '@deepseek-ai/dsh-client-connection'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { UserMessage } from '@deepseek-ai/dsh-session'
import { afterEach, describe, expect, it } from 'vitest'
import Controlled from '../src/runtime.js'

type RpcHandler = (endpoint: string, payload: unknown, signal: AbortSignal) => ReturnType<ConnectionRpcHandler>

class GatewayConnection extends Service {
  readonly peer: PeerScope
  private handler: RpcHandler | undefined

  constructor(ctx: Context) {
    super(ctx, 'connection')
    this.peer = new Peer(ctx.root, { principal: { kind: 'owner' } })
  }

  get rpc() {
    return {
      intercept: (channel: string, _matches: (endpoint: string) => boolean, handler: ConnectionRpcHandler) =>
        this.ctx.effect(() => {
          if (channel !== '/api') throw new Error(`Unexpected RPC channel: ${channel}`)
          this.handler = (endpoint, payload, signal) => handler(endpoint, payload, signal, this.peer)
          return () => { this.handler = undefined }
        }),
      call: async (channel: string, endpoint: string, payload: unknown, signal: AbortSignal) => {
        if (channel !== '/api' || this.handler === undefined) throw new Error('Gateway RPC interceptor is unavailable')
        const wirePayload = JSON.parse(JSON.stringify(payload)) as unknown
        const result = await this.handler(endpoint, wirePayload, signal)
        return JSON.parse(JSON.stringify(result)) as Awaited<ReturnType<ConnectionRpcHandler>>
      },
    }
  }
}

const contexts: Context[] = []
afterEach(async () => { await Promise.all(contexts.splice(0).map(ctx => ctx.fiber.dispose())) })

function clientActions() {
  const require = createRequire(import.meta.url)
  let registration: { id: string; factory: (require: NodeRequire) => Record<string, unknown> } | undefined
  const window = { __ModuleLoader__: { load(value: typeof registration) { registration = value } } }
  const source = readFileSync(new URL('../lib/client.js', import.meta.url), 'utf8')
  vm.runInNewContext(source, { window, AbortController }, { filename: 'lib/client.js' })
  if (registration?.id !== 'dsh-delegation-control') throw new Error('Client bundle did not register with the DSH module loader')
  const bundleRequire: NodeRequire = ((name: string) => {
    if (name === '@deepseek-ai/dsh-client-ui-primitives') return {}
    if (name === '@deepseek-ai/dsh-client-store') return {
      createSnapshotStore<T>(initial: T) {
        let state = initial
        return { getSnapshot: () => state, update: (updater: (draft: T) => void) => { updater(state) } }
      },
    }
    return require(name)
  }) as NodeRequire
  const client = registration.factory(bundleRequire) as { apply(ctx: unknown): void }
  const registrations: Array<{ inject: () => unknown }> = []
  const clientContext = {
    effect: (effect: () => unknown) => effect(),
    locale: { register: () => () => {}, bind: () => (key: string, params?: unknown) => `${key} ${JSON.stringify(params ?? {})}` },
    slots: {
      inject: (_name: string, register: () => unknown) => { register() },
      register: (registration: { inject: () => unknown }) => { registrations.push(registration) },
    },
    connection: undefined as unknown,
  }
  return { client, clientContext, registrations }
}

async function fixture() {
  const ctx = new Context()
  contexts.push(ctx)
  await ctx.plugin(TypertRegistry)
  await ctx.plugin(RemoteAccess)
  await ctx.plugin(GatewayConnection)
  await ctx.plugin(TypertGateway)
  await ctx.plugin(SessionStore)
  await ctx.plugin(AgentRegistry)
  await ctx.plugin(Projections)
  ctx.provide('workingDirectory', { get: () => process.cwd(), ensure: async () => process.cwd(), set: async () => process.cwd() } as never)
  const session = ctx.sessions.create(SessionId(randomUUID()))
  const nextStep: UserMessage[] = [], nextTurn: UserMessage[] = []
  const inbox = { nextStep, nextTurn, get hasPending() { return nextStep.length + nextTurn.length > 0 }, clear: () => { nextStep.length = 0; nextTurn.length = 0 }, append: (target: string, message: UserMessage) => { (target === 'next-turn' ? nextTurn : nextStep).push(message) }, splice: () => {}, claim: () => {} }
  const agent: Agent = { id: session.id, ctx, session, options: {}, status: 'idle', inbox, send: (m,t) => inbox.append(t,m), followup: m => inbox.append('next-turn',m), steer: m => inbox.append('next-step',m), inject: m => inbox.append('next-step',m), cancel: () => inbox.clear(), whenIdle: async () => {}, runMaintenance: task => task(new AbortController().signal) }
  ctx.agents.register(agent)
  await ctx.plugin(Controlled)
  const completed = Promise.withResolvers<SubagentResult>()
  const disposed = { count: 0 }
  const backend = async () => ({
    id: SessionId(randomUUID()),
    result: completed.promise,
    dispose: async () => { disposed.count++; completed.resolve({ output: [], stopReason: 'aborted' }) },
  })
  ctx.subagents.registerProvider({ name: 'test', capabilities: { agentOptions: false, agentPreset: false, outputSchema: false, depthLimit: false }, inheritsParentContext: false, start: backend })
  return { ctx, agent, disposed }
}

describe('compiled Client actions through the DSH Remote gateway', () => {
  it('serializes state, change and stop as { args } and reflects gateway results', async () => {
    const { ctx, agent, disposed } = await fixture()
    const connection = ctx.get('connection') as GatewayConnection
    const { client, clientContext, registrations } = clientActions()
    ;(clientContext as { connection: unknown }).connection = connection
    client.apply(clientContext)
    const actions = registrations[0]?.inject() as {
      hooks: { delegationUi: { getSnapshot(): { views: Record<string, { mode: string; revision: number }> } } }
      read(id: string): Promise<void>
      change(id: string, mode: 'off' | 'confirm' | 'auto', revision: number): Promise<void>
      stop(id: string): Promise<void>
    }
    if (actions === undefined) throw new Error('Client slot did not register its actions')

    const signal = new AbortController().signal
    const barePayload = await connection.rpc.call('/api', 'delegationControl/state', { agentId: agent.id }, signal)
    expect(barePayload).toMatchObject({ ok: false })
    if (!barePayload.ok) expect(barePayload.error.message).toContain('plain-object args field')
    const oldAgentKey = await connection.rpc.call('/api', 'delegationControl/state', { args: { agent: agent.id } }, signal)
    expect(oldAgentKey).toMatchObject({ ok: false })
    if (!oldAgentKey.ok) expect(oldAgentKey.error.message).toContain('missing "agentId"')

    await actions.read(agent.id)
    expect(actions.hooks.delegationUi.getSnapshot().views[agent.id]).toMatchObject({ mode: 'auto', revision: 0 })
    const run = await ctx.subagents.startActivation({
      provider: 'test', label: 'integration child',
      request: { parent: agent, prompt: [{ type: 'text', text: 'hold until stopped' }] },
      signal: new AbortController().signal, delivery: 'caller',
    })
    await actions.change(agent.id, 'confirm', 0)
    expect(actions.hooks.delegationUi.getSnapshot().views[agent.id]).toMatchObject({ mode: 'confirm', revision: 1 })
    await actions.stop(agent.id)
    expect(actions.hooks.delegationUi.getSnapshot().views[agent.id]).toMatchObject({ mode: 'off', revision: 2 })
    await expect(run.result).resolves.toMatchObject({ stopReason: 'aborted' })
    expect(disposed.count).toBe(1)
  })
})
