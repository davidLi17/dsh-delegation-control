import { randomUUID } from 'node:crypto'
import { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { SessionId } from '@deepseek-ai/dsh-session'
import BaseRuntime, { SubagentError } from '@deepseek-ai/dsh-subagent'
import type { Config, SubagentActivationSpec, SubagentActivation, SubagentSendMessageOptions } from '@deepseek-ai/dsh-subagent'
import { deliverSubagentPrompt } from '@deepseek-ai/dsh-subagent/internal'
import type { HostPromptDeliverer } from '@deepseek-ai/dsh-subagent/internal'
import type { ContentBlock, MessageId } from '@deepseek-ai/dsh-llm'
import { Policy } from './policy.js'
import type { Mode, PolicyState } from './policy.js'
import { ControlApi } from './api.js'

export interface StopResult { stopped: number; failures: { childSessionId: SessionId; message: string }[] }

/** Bundle-selected service provider, delegating execution and disposal to stock DSH. */
export default class ControlledSubagents extends BaseRuntime {
  readonly policy: Policy
  private readonly members = new Map<SessionId, { parent: Agent; owner: Agent }>()
  private readonly turns = new WeakMap<Agent, number>()
  private readonly nextTurns = new Map<SessionId, number>()
  private readonly stops = new Map<Agent, Promise<StopResult>>()

  constructor(ctx: Context, config: Config) {
    super(ctx, config)
    this.policy = new Policy(ctx)
    const hostDeliver = Reflect.get(BaseRuntime.prototype, deliverSubagentPrompt) as HostPromptDeliverer[typeof deliverSubagentPrompt]
    if (typeof hostDeliver !== 'function') throw new Error('Unsupported DSH subagent host-delivery API; requires 0.2.1-rc.2.')
    // Override the documented host adapter only on this plugin-owned instance.
    Object.defineProperty(this, deliverSubagentPrompt, { configurable: true, value: async (...args: Parameters<typeof hostDeliver>) => {
      const [parent, childId, content, source, signal, delivery] = args
      using permit = await this.policy.acquire(parent, summarize(content), signal)
      const arm = delivery === 'queue' || ctx.get('agents')?.get(childId)?.status !== 'running'
      if (arm) this.arm(childId)
      try { permit.check(); return await hostDeliver.call(this, parent, childId, content, source, permit.signal, delivery) }
      catch (error) { if (arm) this.disarm(childId); throw error }
    } })
    ctx.on('subagent/start', info => {
      const child = ctx.get('agents')?.get(info.id)
      const parentId = child?.session.header.parentSession
      const parent = parentId === undefined ? undefined : ctx.get('agents')?.get(parentId)
      if (parent !== undefined) this.members.set(info.id, { parent, owner: this.policy.owner(parent) })
    })
    ctx.on('subagent/end', info => { this.members.delete(info.id); this.nextTurns.delete(info.id) })
    ctx.on('agent/pre-step', async (event, next) => {
      if (event.agent.session.header.origin !== 'subagent' || this.turns.get(event.agent) === event.turn) return next()
      const owner = this.policy.owner(event.agent)
      const mode = this.policy.state(owner.session).mode
      if (mode === 'off') return { kind: 'reject' }
      if (mode === 'confirm' && !this.disarm(event.agent.id)) {
        try { using permit = await this.policy.acquire(event.agent, 'Resume delegated work after a background result.', event.signal); permit.check() }
        catch (error) {
          if (!(error instanceof SubagentError) && !event.signal.aborted) ctx.logger.warn('Delegation resume rejected: %s', String(error))
          return { kind: 'reject' }
        }
      } else if (mode === 'auto') this.disarm(event.agent.id)
      this.turns.set(event.agent, event.turn)
      return next()
    })
    ctx.inject(['systemPrompt'], (scope) => scope.systemPrompt.context({
      name: 'delegation-control:task-policy', order: scope.systemPrompt.getContextOrder('SUBAGENT_DELEGATION'),
      text: ({ agent }) => {
        if (agent === undefined) return ''
        const mode = this.policy.state(this.policy.owner(agent).session).mode
        const permission = mode === 'off' ? 'Subagents are disabled for this task. Complete the work directly.'
          : mode === 'confirm' ? 'Each subagent launch and additional task requires user confirmation.'
            : 'Delegation is permitted for this task; it is optional.'
        return permission + ' Judge the task before choosing a role: handle simple questions and tightly coupled steps directly. Delegate only independent work whose benefit exceeds startup, coordination, waiting and review costs. Keep the original scope and completion criteria; do not turn review suggestions into extra tasks. Only the user can change this setting.'
      },
    }))
    ctx.plugin((apiCtx) => { new ControlApi(apiCtx, this) })
  }

  override startActivation(spec: SubagentActivationSpec & { readonly childId: SessionId }): Promise<SubagentActivation & { readonly messageId: MessageId }>
  override startActivation(spec: SubagentActivationSpec): Promise<SubagentActivation>
  override async startActivation(spec: SubagentActivationSpec): Promise<SubagentActivation> {
    using permit = await this.policy.acquire(spec.request.parent, spec.label, spec.signal)
    const local = this.getProvider(spec.provider)?.prepareContinuable !== undefined
    const childId = local ? spec.childId ?? SessionId(randomUUID()) : undefined
    if (childId !== undefined) this.arm(childId)
    try {
      permit.check()
      const run = await super.startActivation({ ...spec, signal: permit.signal, ...(childId === undefined ? {} : { childId }) })
      this.members.set(run.childId, { parent: spec.request.parent, owner: permit.owner })
      void run.result.finally(() => { this.members.delete(run.childId) }).catch(() => undefined)
      return run
    } catch (error) { if (childId !== undefined) this.disarm(childId); throw error }
  }

  override async sendMessage(sender: Agent, targetId: SessionId, content: ContentBlock[], options: SubagentSendMessageOptions): Promise<MessageId> {
    // Reporting to the independent Lead stays available, including after Off.
    const target = this.ctx.get('agents')?.get(targetId)
    if (sender.session.header.parentSession === targetId && target?.session.header.origin !== 'subagent') return super.sendMessage(sender, targetId, content, options)
    using permit = await this.policy.acquire(sender, summarize(content), options.signal)
    const arm = target?.status !== 'running'
    if (arm) this.arm(targetId)
    try { permit.check(); return await super.sendMessage(sender, targetId, content, { ...options, signal: permit.signal }) }
    catch (error) { if (arm) this.disarm(targetId); throw error }
  }

  async change(agent: Agent, mode: Mode, revision: number): Promise<PolicyState> {
    if (this.stops.has(agent)) throw new SubagentError('Wait for delegated work to stop.', 'DELEGATION_STOPPING')
    const state = this.policy.set(agent, mode, revision)
    for (const [id, member] of this.members) if (member.owner === agent) {
      this.nextTurns.delete(id)
      if (mode !== 'auto') this.ctx.get('agents')?.get(id)?.inbox.clear()
    }
    await this.ctx.get('sessionPersistence')?.flush()
    return state
  }

  async stopAll(agent: Agent): Promise<StopResult> {
    const existing = this.stops.get(agent)
    if (existing !== undefined) return existing
    this.policy.set(agent, 'off', this.policy.state(agent.session).revision)
    const operation = this.stopOwned(agent).finally(() => { this.stops.delete(agent) })
    this.stops.set(agent, operation)
    return operation
  }

  private async stopOwned(owner: Agent): Promise<StopResult> {
    // Cancellable preparation finishes before selecting the live branches.
    const pending = this.policy.settled(owner)
    const members = [...this.members].filter(([, member]) => member.owner === owner)
    const result = await Promise.all(members.filter(([, member]) => member.parent === owner).map(async ([id, member]) => {
      try { await this.drainChildren(member.parent, [id]); return null }
      catch (error) { return { childSessionId: id, message: String(error) } }
    }))
    await pending
    await this.ctx.get('sessionPersistence')?.flush()
    const failures = result.filter(item => item !== null)
    return { stopped: members.filter(([id]) => !this.members.has(id)).length, failures }
  }
  private arm(id: SessionId): void { this.nextTurns.set(id, (this.nextTurns.get(id) ?? 0) + 1) }
  private disarm(id: SessionId): boolean {
    const count = this.nextTurns.get(id) ?? 0
    if (count === 0) return false
    if (count === 1) this.nextTurns.delete(id)
    else this.nextTurns.set(id, count - 1)
    return true
  }
}

function summarize(content: readonly ContentBlock[]): string {
  return content.filter(block => block.type === 'text').map(block => block.text).join('\n').slice(0,2000)
}
