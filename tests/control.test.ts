import { randomUUID } from 'node:crypto'
import { Context } from '@deepseek-ai/cordis'
import AgentRegistry from '@deepseek-ai/dsh-agent'
import SessionStore, { Session, SessionId, SessionLogOffset } from '@deepseek-ai/dsh-session'
import Projections from '@deepseek-ai/dsh-session-projection'
import BaseRuntime from '@deepseek-ai/dsh-subagent'
import { deliverSubagentPrompt } from '@deepseek-ai/dsh-subagent/internal'
import Approval from '@deepseek-ai/dsh-user-approval'
import { describe, it, expect, onTestFinished, vi } from 'vitest'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { SubagentResult } from '@deepseek-ai/dsh-subagent'
import type { RemoteInvocation, PeerId } from '@deepseek-ai/dsh-typert-protocol'
import type { UserMessage } from '@deepseek-ai/dsh-session'
import Controlled from '../src/runtime.js'

async function fixture() {
  const ctx = new Context()
  onTestFinished(() => ctx.fiber.dispose())
  await ctx.plugin(SessionStore)
  await ctx.plugin(AgentRegistry)
  await ctx.plugin(Projections)
  ctx.provide('workingDirectory', { get: () => process.cwd(), ensure: async () => process.cwd(), set: async () => process.cwd() } as never)
  const session = ctx.sessions.create(SessionId(randomUUID()))
  const nextStep: UserMessage[] = [], nextTurn: UserMessage[] = []
  const inbox = { nextStep, nextTurn, get hasPending() { return nextStep.length + nextTurn.length > 0 }, clear: () => { nextStep.length = 0; nextTurn.length = 0 }, append: (target: string, message: UserMessage) => { (target === 'next-turn' ? nextTurn : nextStep).push(message) }, splice: vi.fn(), claim: vi.fn() }
  const agent: Agent = { id: session.id, ctx, session, options: {}, status: 'idle', inbox, send: (m,t) => inbox.append(t,m), followup: m => inbox.append('next-turn',m), steer: m => inbox.append('next-step',m), inject: m => inbox.append('next-step',m), cancel: () => inbox.clear(), whenIdle: async () => {}, runMaintenance: task => task(new AbortController().signal) }
  ctx.agents.register(agent)
  const fiber = await ctx.plugin(Controlled)
  const runtime = ctx.subagents as Controlled
  const signal = new AbortController().signal
  const api = ctx.extend({ invocation: { request: { namespace: 'delegationControl', method: 'change', args: {} }, service: 'delegationControl', signal,
    peer: { id: 'test-owner' as PeerId, ctx, principal: { kind: 'owner' }, interactions: 'answer', signal, dispose: async () => {} },
    uplink: <In>(): AsyncIterable<In> => ({ [Symbol.asyncIterator]: () => ({ next: async () => ({ done: true, value: undefined }) }) }),
  } satisfies RemoteInvocation }).delegationControl
  const backend = vi.fn(async () => {
    const result = Promise.withResolvers<SubagentResult>()
    return { id: SessionId(randomUUID()), result: result.promise, dispose: async () => { result.resolve({ output: [], stopReason: 'aborted' }) } }
  })
  const register = () => ctx.subagents.registerProvider({ name:'test', capabilities:{agentOptions:false,agentPreset:false,outputSchema:false,depthLimit:false}, inheritsParentContext:false, start:backend })
  register()
  const start = () => ctx.subagents.startActivation({ provider:'test', label:'independent work', request:{parent:agent,prompt:[{type:'text',text:'work'}]}, signal, delivery:'caller' })
  return { ctx, runtime, api, agent, backend, start, signal, fiber, register }
}

describe('standalone delegation control with stock DSH', () => {
  it('defaults auto and blocks provider creation after the user selects off', async () => {
    const f = await fixture()
    expect(f.api.state(f.agent).mode).toBe('auto')
    const run = await f.start(); await run.dispose()
    expect(f.backend).toHaveBeenCalledOnce()
    f.backend.mockClear()
    await f.api.change(f.agent,'off',0)
    expect(f.api.state(f.agent).mode).toBe('off')
    await expect(f.start()).rejects.toMatchObject({code:'DELEGATION_DISABLED'})
    expect(f.backend).not.toHaveBeenCalled()
  })
  it('permits only the interactive user to change the policy', async () => {
    const f = await fixture()
    await expect(f.ctx.delegationControl.change(f.agent,'auto',0)).rejects.toThrow('Only the interactive local user')
    await f.api.change(f.agent,'auto',0)
    const run = await f.start(); await run.dispose()
    expect(f.backend).toHaveBeenCalledOnce()
  })
  it('stops external members and supports re-enabling in the same task', async () => {
    const f = await fixture()
    await f.api.change(f.agent,'auto',0)
    const run = await f.start()
    expect(await f.api.stop(f.agent)).toMatchObject({stopped:1,failures:[],state:{mode:'off'}})
    expect(await run.result).toMatchObject({stopReason:'aborted'})
    await f.api.change(f.agent,'auto',2)
    const next = await f.start(); await next.dispose()
    expect(f.backend).toHaveBeenCalledTimes(2)
  })
  it('revokes pending creation and disposes a late backend', async () => {
    const f = await fixture()
    await f.api.change(f.agent,'auto',0)
    const entered = Promise.withResolvers<void>(), release = Promise.withResolvers<void>()
    const disposed = vi.fn(async () => {})
    f.backend.mockImplementationOnce(async () => { entered.resolve(); await release.promise; return {id:SessionId(randomUUID()), result:Promise.resolve({output:[],stopReason:'aborted' as const}), dispose:disposed} })
    const rejected = expect(f.start()).rejects.toBeDefined()
    await entered.promise
    const stopping = f.api.stop(f.agent)
    release.resolve()
    await rejected; await stopping
    expect(disposed).toHaveBeenCalledOnce()
  })
  it('asks for every creation and rejects a late approval after off', async () => {
    const f = await fixture()
    await f.ctx.plugin(Approval)
    f.agent.session.append('turn/start',{turn:1})
    await f.api.change(f.agent,'confirm',0)
    const grant = Promise.withResolvers<'allowed-once'>(), asked = Promise.withResolvers<void>()
    const answer = vi.fn(() => { asked.resolve(); return grant.promise })
    f.ctx.on('approval/request',answer)
    const rejected = expect(f.start()).rejects.toBeDefined()
    await asked.promise; await f.api.change(f.agent,'off',1); grant.resolve('allowed-once'); await rejected
    expect(f.backend).not.toHaveBeenCalled()
    await f.api.change(f.agent,'confirm',2)
    const first = await f.start(), second = await f.start()
    await first.dispose(); await second.dispose()
    expect(answer).toHaveBeenCalledTimes(3)
  })
  it('blocks both model messages and the stock Team host-delivery adapter', async () => {
    const f = await fixture()
    await f.api.change(f.agent,'off',0)
    const child = SessionId('not-created')
    await expect(f.runtime.sendMessage(f.agent,child,[{type:'text',text:'again'}],{signal:f.signal})).rejects.toMatchObject({code:'DELEGATION_DISABLED'})
    const deliver = Reflect.get(f.runtime,deliverSubagentPrompt)
    await expect(deliver(f.agent,child,[{type:'text',text:'again'}],{kind:'user'},f.signal,'steer')).rejects.toMatchObject({code:'DELEGATION_DISABLED'})
  })
  it('stores ignorable plugin records readable by an unmodified Session reader', async () => {
    const f = await fixture()
    await f.api.change(f.agent,'auto',0)
    await f.api.change(f.agent,'off',1)
    const events = f.agent.session.snapshotEvents()
    const record = events.find(event => event.type === 'plugin:dsh-delegation-control/policy')
    expect(record?.ignorable).toBe(true)
    const restored = Session.fromRestore(f.agent.id,events,f.agent.session.header,SessionLogOffset(0),'shared-frozen')
    expect(f.runtime.policy.state(restored).mode).toBe('off')
    const fork = Session.create(SessionId('user-side'),events,{...f.agent.session.header,id:SessionId('user-side'),isSeeded:true,parentSession:f.agent.id},SessionLogOffset(events.length))
    expect(f.runtime.policy.state(fork).mode).toBe('auto')
  })
  it('restores the stock provider when the plugin is removed', async () => {
    const f = await fixture()
    await f.fiber.dispose()
    await f.ctx.plugin(BaseRuntime)
    f.register()
    const run = await f.start(); await run.dispose()
    expect(f.backend).toHaveBeenCalledOnce()
    expect(f.ctx.get('delegationControl')).toBeUndefined()
  })
})
