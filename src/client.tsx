import { useEffect, useState } from 'react'
import { Button, Menu, Toast } from '@deepseek-ai/dsh-client-ui-primitives'
import { createSnapshotStore } from '@deepseek-ai/dsh-client-store'
import type { Context } from '@deepseek-ai/cordis'
import type { ConnectionHandle } from '@deepseek-ai/dsh-client-connection/client'
type ClientContext = Context & { connection: ConnectionHandle }
import type {} from '@deepseek-ai/dsh-client-connection/client'
import type {} from '@deepseek-ai/dsh-client-ui-slots'
import type {} from '@deepseek-ai/dsh-client-locale/client'
import type {} from '@deepseek-ai/dsh-client-ui-conversation/client'
import type {} from '@deepseek-ai/dsh-client-ui-renderer/client'
import type {} from '@deepseek-ai/dsh-client-ui-session/client'
import type { PropsRuntime, PropsLocale, InjectFace } from '@deepseek-ai/dsh-client-ui-slots'
import type { ObservableSnapshot } from '@deepseek-ai/dsh-client-store'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type { Mode, PolicyState } from './policy.js'

const NS = 'delegation-control'
const zh = {
  title: '当前任务的子智能体', unknown: '子智能体', off: '子智能体：关闭', confirm: '子智能体：每次确认', auto: '子智能体：自动',
  busy: '正在应用…', stop: '停止全部并关闭后续调度', changed: '当前任务的委派设置已更新',
  stopped: '已关闭调度，停止 {count} 个成员', failed: '操作未完成：{reason}', partial: '调度已关闭；停止失败：{reason}',
  guidance: '允许使用后，仍按任务收益决定是否委派', approval: '每次确认需要启用 DSH 的交互审批', retry: '重新读取状态',
}
const en: Record<keyof typeof zh, string> = {
  title: 'Subagents for this task', unknown: 'Subagents', off: 'Subagents: off', confirm: 'Subagents: confirm', auto: 'Subagents: auto',
  busy: 'Applying…', stop: 'Stop all and disable delegation', changed: 'Task delegation setting updated',
  stopped: 'Delegation disabled; stopped {count} members', failed: 'Operation incomplete: {reason}', partial: 'Delegation disabled; stop failures: {reason}',
  guidance: 'When allowed, delegate only when it benefits this task', approval: 'Confirmation requires DSH interactive approvals', retry: 'Refresh status',
}
declare module '@deepseek-ai/dsh-client-ui-slots' {
  interface LocaleNamespaceMap { 'delegation-control': keyof typeof zh }
  interface SlotMap { 'shell.overlay': { kind: 'list'; scope: 'root' } }
}
interface View extends PolicyState { ownerSessionId: SessionId }
interface UiState { views: Record<string, View>; busy: SessionId[]; notice: { seq: number; text: string; success: boolean } | null }
interface Actions {
  hooks: { delegationUi: ObservableSnapshot<UiState> }
  read: (id: SessionId) => Promise<void>
  change: (id: SessionId, mode: Mode, revision: number) => Promise<void>
  stop: (id: SessionId) => Promise<void>
  dismiss: () => void
}
type Props = PropsRuntime<'conversation.session.header.actions'> & PropsLocale<typeof NS> & InjectFace<Actions>

/** Reuses the original header selector and global outcome presentation. */
export function Control({ sessionId, useDelegationUi, read, change, stop, t }: Props) {
  const [open, setOpen] = useState(false)
  const view = useDelegationUi(state => state.views[sessionId])
  const busy = useDelegationUi(state => state.busy.includes(sessionId))
  useEffect(() => { void read(sessionId) }, [read, sessionId])
  if (view !== undefined && view.ownerSessionId !== sessionId) return null
  return <Menu open={open} portal autoFocus align="end"
    anchor={<Button variant="toolbar" size="sm" aria-label={t('title')} aria-expanded={open} disabled={busy}
      onClick={() => { setOpen(!open); if (!open) void read(sessionId) }}>{t(busy ? 'busy' : view?.mode ?? 'unknown')}</Button>}
    selectedId={view?.mode}
    items={[
      { type: 'label', id: 'guidance', text: t('guidance') },
      ...(['off','confirm','auto'] as const).map(mode => ({ id: mode, label: t(mode), disabled: view === undefined })),
      { type: 'label', id: 'approval', text: t('approval') },
      { type: 'separator', id: 'separator' },
      { id: 'stop', label: t('stop'), danger: true },
      { id: 'retry', label: t('retry') },
    ]}
    onClose={() => setOpen(false)} onSelect={id => {
      setOpen(false)
      if (id === 'stop') void stop(sessionId)
      else if (id === 'retry') void read(sessionId)
      else if (view !== undefined && (id === 'off' || id === 'confirm' || id === 'auto')) void change(sessionId, id, view.revision)
    }} />
}
function Notice({ useDelegationUi, dismiss }: PropsRuntime<'shell.overlay'> & InjectFace<Actions>) {
  const notice = useDelegationUi(state => state.notice)
  return notice === null ? null : <Toast key={notice.seq} text={notice.text} onDone={dismiss} {...notice.success ? { tone: 'success' as const } : {}} />
}

export const inject = ['connection', 'slots', 'locale']
export function apply(ctx: ClientContext): void {
  ctx.effect(() => ctx.locale.register(NS, { zh, en }), 'delegation-control: locales')
  const t = ctx.locale.bind(NS)
  const ui = createSnapshotStore<UiState>({ views: {}, busy: [], notice: null })
  const lifecycle = new AbortController()
  ctx.effect(() => () => lifecycle.abort(), 'delegation-control: client requests')
  let seq = 0
  const notify = (text: string, success = false): void => {
    if (!lifecycle.signal.aborted) ui.update(state => { state.notice = { seq: ++seq, text, success } })
  }
  const rpc = async <T,>(method: string, args: Record<string, unknown>): Promise<T> => {
    const result = await ctx.connection.rpc.call('/api', 'delegationControl/' + method, { args }, lifecycle.signal)
    if (!result.ok) throw new Error(result.error.message)
    return result.value as T
  }
  const accept = (id: SessionId, view: View): void => {
    if (!lifecycle.signal.aborted) ui.update(state => { if ((state.views[id]?.revision ?? -1) <= view.revision) state.views[id] = view })
  }
  const read = async (id: SessionId): Promise<void> => {
    try { accept(id, await rpc<View>('state', { agentId: id })) }
    catch (error) { notify(t('failed', { reason: String(error) })) }
  }
  const operate = async (id: SessionId, run: () => Promise<void>): Promise<void> => {
    if (ui.getSnapshot().busy.includes(id)) return
    ui.update(state => { state.busy = [...state.busy, id] })
    try { await run() }
    catch (error) { notify(t('failed', { reason: String(error) })) }
    finally { if (!lifecycle.signal.aborted) ui.update(state => { state.busy = state.busy.filter(value => value !== id) }) }
  }
  const actions: Actions = {
    hooks: { delegationUi: ui }, read,
    change: (id, mode, revision) => operate(id, async () => {
      accept(id, await rpc<View>('change', { agentId: id, mode, revision })); notify(t('changed'), true)
    }),
    stop: id => operate(id, async () => {
      const result = await rpc<{ state: View; stopped: number; failures: { message: string }[] }>('stop', { agentId: id })
      accept(id, result.state)
      notify(result.failures.length ? t('partial', { reason: result.failures.map(item => item.message).join('; ') }) : t('stopped', { count: result.stopped }), result.failures.length === 0)
    }),
    dismiss: () => ui.update(state => { state.notice = null }),
  }
  ctx.slots.inject('conversation.session.header.actions', () => ctx.slots.register({
    name: 'conversation.session.header.actions', id: 'delegation-control', order: 11, locale: NS, inject: () => actions,
  }, Control))
  ctx.slots.inject('shell.overlay', () => ctx.slots.register({ name: 'shell.overlay', id: 'delegation-control-notice', inject: () => actions }, Notice))
}
