import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { SessionSeq, appendPluginRecord, pluginRecordOf } from '@deepseek-ai/dsh-session'
import type { Session, SessionId } from '@deepseek-ai/dsh-session'
import { SubagentError } from '@deepseek-ai/dsh-subagent'
import type {} from '@deepseek-ai/dsh-user-approval'
import { z } from 'zod'

export const policySchema = z.object({ mode: z.enum(['off', 'confirm', 'auto']), revision: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER) }).strict()
export type PolicyState = z.infer<typeof policySchema>
export type Mode = PolicyState['mode']
const RECORD = 'plugin:dsh-delegation-control/policy' as const

declare module '@deepseek-ai/dsh-session/types' {
  interface PluginRecordMap { 'plugin:dsh-delegation-control/policy': PolicyState }
}

export interface Permit extends Disposable {
  readonly owner: Agent
  readonly signal: AbortSignal
  check(): void
}
interface Pending { owner: Agent; controller: AbortController; done: PromiseWithResolvers<void> }

/** Reuses the original revocable permits; plugin records need no Session-format patch. */
export class Policy {
  private readonly cache = new WeakMap<Session, { next: number; state: PolicyState }>()
  private readonly pending = new Set<Pending>()
  private disposed = false
  constructor(private readonly ctx: Context) {
    ctx.effect(() => async () => {
      this.disposed = true
      const pending = [...this.pending]
      for (const item of pending) item.controller.abort()
      await Promise.all(pending.map(item => item.done.promise))
    }, 'delegation-control: pending requests')
  }

  state(session: Session): PolicyState {
    const cached = this.cache.get(session) ?? { next: session.inheritedEventCount, state: { mode: 'auto' as const, revision: 0 } }
    for (; cached.next < session.seq; cached.next++) {
      const event = session.eventAt(SessionSeq(cached.next))
      const record = event === undefined ? undefined : pluginRecordOf(event)
      if (record?.type === RECORD) cached.state = policySchema.parse(record.data)
    }
    this.cache.set(session, cached)
    return cached.state
  }

  owner(agent: Agent): Agent {
    const visited = new Set<SessionId>()
    let current = agent
    while (current.session.header.origin === 'subagent' && current.session.header.parentSession !== undefined) {
      if (visited.has(current.id)) throw new SubagentError('Invalid delegation lineage.', 'DELEGATION_UNAVAILABLE')
      visited.add(current.id)
      const parent = this.ctx.get('agents')?.get(current.session.header.parentSession)
      if (parent === undefined) throw new SubagentError('The controlling conversation is unavailable.', 'DELEGATION_UNAVAILABLE')
      current = parent
    }
    return current
  }

  set(owner: Agent, mode: Mode, revision: number): PolicyState {
    if (this.owner(owner) !== owner) throw new SubagentError('Change delegation in the controlling conversation.', 'DELEGATION_OWNER_REQUIRED')
    if (this.state(owner.session).revision !== revision) throw new SubagentError('The setting changed. Refresh and retry.', 'DELEGATION_CONFLICT')
    const next = policySchema.parse({ mode, revision: revision + 1 })
    appendPluginRecord(owner.session, RECORD, next)
    this.cancel(owner)
    return next
  }

  cancel(owner: Agent): void {
    for (const item of this.pending) if (item.owner === owner) item.controller.abort()
  }
  async settled(owner: Agent): Promise<void> {
    await Promise.all([...this.pending].filter(item => item.owner === owner).map(item => item.done.promise))
  }

  async acquire(caller: Agent, reason: string, signal: AbortSignal): Promise<Permit> {
    signal.throwIfAborted()
    if (this.disposed) throw new SubagentError('Delegation control is unloading.', 'DELEGATION_CANCELLED')
    const owner = this.owner(caller)
    const state = this.state(owner.session)
    if (state.mode === 'off') throw new SubagentError('Subagents are disabled for this task. Complete the work directly; only the user can enable delegation.', 'DELEGATION_DISABLED')
    const item: Pending = { owner, controller: new AbortController(), done: Promise.withResolvers<void>() }
    this.pending.add(item)
    const combined = AbortSignal.any([signal, item.controller.signal])
    const release = (): void => { this.pending.delete(item); item.done.resolve() }
    const check = (): void => {
      combined.throwIfAborted()
      if (this.disposed || this.state(owner.session).revision !== state.revision) throw new SubagentError('Delegation permission expired.', 'DELEGATION_CANCELLED')
    }
    try {
      if (state.mode === 'confirm') {
        const approval = this.ctx.get('approval')
        if (approval === undefined) throw new SubagentError('Interactive approval is unavailable.', 'DELEGATION_CONFIRMATION_UNAVAILABLE')
        const result = await approval.request({ agent: owner, toolName: 'subagent_delegation', reason, signal: combined })
        if (result !== 'allowed-once') throw new SubagentError('Delegation was not approved.', 'DELEGATION_REJECTED')
      }
      check()
      return { owner, signal: combined, check, [Symbol.dispose]: release }
    } catch (error) { release(); throw error }
  }
}
