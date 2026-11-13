import { useState } from 'react'
import { api, type Action, type VMSummary } from './api'
import { toast } from './toast'

const labels: Record<Action, string> = {
  start: 'Start',
  stop: 'Stop',
  forcestop: 'Force stop',
  restart: 'Restart',
  pause: 'Pause',
  unpause: 'Resume',
  migrate: 'Migrate',
  softreboot: 'Soft reboot',
}

const confirmText: Partial<Record<Action, string>> = {
  stop: 'Stop VM {name}?',
  forcestop: 'Force stop VM {name}? (like pulling the plug)',
  restart: 'Restart VM {name}?',
  migrate: 'Live-migrate VM {name} to another node?',
}

/** Actions that make sense for the VM's current status */
export function actionsFor(s: VMSummary, full: boolean): Action[] {
  const st = s.status
  if (st === 'Paused') return full ? ['unpause', 'stop', 'forcestop'] : ['unpause']
  if (st === 'Stopped' || st === 'Halted' || st === 'ErrorUnschedulable' || st === 'CrashLoopBackOff')
    return st === 'Stopped' || st === 'Halted' ? ['start'] : ['start', 'stop']
  if (st === 'Running') return full ? ['stop', 'restart', 'softreboot', 'pause', 'migrate', 'forcestop'] : ['stop', 'restart']
  if (st === 'Stopping' || st === 'Terminating') return full ? ['forcestop'] : []
  // Starting, Provisioning, WaitingForVolumeBinding, Migrating, errors...
  return full ? ['stop', 'forcestop'] : ['stop']
}

export function VMActions({ vm, full, onDone }: { vm: VMSummary; full: boolean; onDone?: () => void }) {
  const [busy, setBusy] = useState<Action | null>(null)
  const run = async (a: Action) => {
    const c = confirmText[a]
    if (c && !confirm(c.replace('{name}', vm.name))) return
    setBusy(a)
    try {
      await api.action(vm.namespace, vm.name, a)
      toast.ok(`${labels[a]}: ${vm.name}`)
      onDone?.()
    } catch (e) {
      toast.err(`${labels[a]} ${vm.name}: ${e instanceof Error ? e.message : e}`)
    } finally {
      setBusy(null)
    }
  }
  return (
    <span className="actions">
      {actionsFor(vm, full).map((a) => (
        <button
          key={a}
          className={a === 'forcestop' ? 'btn btn-danger' : a === 'start' || a === 'unpause' ? 'btn btn-primary' : 'btn'}
          disabled={busy !== null}
          onClick={(e) => {
            e.stopPropagation()
            run(a)
          }}
        >
          {busy === a ? '…' : labels[a]}
        </button>
      ))}
    </span>
  )
}

export function StatusBadge({ status }: { status: string }) {
  const cls =
    status === 'Running'
      ? 'ok'
      : status === 'Stopped' || status === 'Halted'
        ? 'off'
        : status === 'Paused'
          ? 'warn'
          : /Error|Crash|Unschedulable|Fail|Unknown/.test(status)
            ? 'err'
            : 'busy'
  return <span className={`badge badge-${cls}`}>{status}</span>
}
