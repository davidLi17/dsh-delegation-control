import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { Remote, TypertRemoteService, RemoteError } from '@deepseek-ai/dsh-typert-protocol'
import { z } from 'zod'
import type ControlledSubagents from './runtime.js'
import { policySchema } from './policy.js'

declare module '@deepseek-ai/cordis' { interface Context { delegationControl: ControlApi } }

/** The standard authenticated RPC gateway owns identity and Agent lookup. */
export class ControlApi extends TypertRemoteService {
  constructor(ctx: Context, private readonly runtime: ControlledSubagents) { super(ctx, 'delegationControl') }
  @Remote
  state(agent: Agent) {
    const owner = this.runtime.policy.owner(agent)
    return { ...this.runtime.policy.state(owner.session), ownerSessionId: owner.id }
  }
  @Remote
  async change(agent: Agent, mode: unknown, revision: unknown) {
    this.user()
    const parsed = policySchema.parse({ mode, revision })
    await this.runtime.change(agent, parsed.mode, parsed.revision)
    return this.state(agent)
  }
  @Remote
  async stop(agent: Agent) {
    this.user()
    const result = await this.runtime.stopAll(agent)
    return { ...result, state: this.state(agent) }
  }
  private user(): void {
    const peer = this.ctx.invocation?.peer
    if (peer?.principal.kind !== 'owner' || peer.interactions !== 'answer') {
      throw new RemoteError('gateway/bad-request', 'Only the interactive local user can change delegation.', {})
    }
  }
}
