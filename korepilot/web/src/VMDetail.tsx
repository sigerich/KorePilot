import { useEffect, useState } from 'react'
import { api } from './api'
import { age, go, usePoll } from './hooks'
import { SerialConsole } from './SerialConsole'
import { toast } from './toast'
import { StatusBadge, VMActions } from './VMActions'
import { VncConsole } from './VncConsole'

const TABS = ['overview', 'vnc', 'serial', 'yaml', 'events'] as const
type Tab = (typeof TABS)[number]
const tabLabel: Record<Tab, string> = { overview: 'Overview', vnc: 'VNC console', serial: 'Serial console', yaml: 'YAML', events: 'Events' }

export function VMDetail({ ns, name, tab }: { ns: string; name: string; tab?: string }) {
  const current: Tab = (TABS as readonly string[]).includes(tab ?? '') ? (tab as Tab) : 'overview'
  const { data, error, reload } = usePoll(() => api.vm(ns, name), [ns, name], 3000)
  const s = data?.summary
  const running = !!data?.vmi && ['Running', 'Paused', 'Migrating'].includes(s?.status ?? '')

  const remove = async () => {
    if (!confirm(`Delete VM ${ns}/${name} and its disks (DataVolumes)? This cannot be undone.`)) return
    try {
      await api.remove(ns, name)
      toast.ok(`Deleting ${name}`)
      go()
    } catch (e) {
      toast.err(`Delete ${name}: ${e instanceof Error ? e.message : e}`)
    }
  }

  return (
    <section>
      <div className="toolbar">
        <a className="back" href="#/">
          ← VMs
        </a>
        <h1>
          {name} <span className="muted small">{ns}</span>
        </h1>
        {s && <StatusBadge status={s.status} />}
        <div className="spacer" />
        {s && <VMActions vm={s} full onDone={reload} />}
        <button className="btn btn-danger" onClick={remove}>
          Delete
        </button>
      </div>
      {error && <div className="alert">{error}</div>}

      <nav className="tabs">
        {TABS.map((t) => (
          <a key={t} className={t === current ? 'tab active' : 'tab'} href={`#/vm/${encodeURIComponent(ns)}/${encodeURIComponent(name)}/${t}`}>
            {tabLabel[t]}
          </a>
        ))}
      </nav>

      {data && current === 'overview' && <Overview d={data} />}
      {current === 'vnc' && (running ? <VncConsole ns={ns} name={name} /> : <NotRunning />)}
      {current === 'serial' && (running ? <SerialConsole ns={ns} name={name} /> : <NotRunning />)}
      {data && current === 'yaml' && <YamlEditor ns={ns} name={name} yaml={data.yaml} onSaved={reload} />}
      {current === 'events' && <Events ns={ns} name={name} />}
    </section>
  )
}

function NotRunning() {
  return <p className="muted">The VM is not running: start it to open a console.</p>
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function Overview({ d }: { d: { summary: any; vm: any; vmi: any } }) {
  const s = d.summary
  const spec = d.vm?.spec?.template?.spec ?? {}
  const disks: any[] = spec.volumes ?? [] // eslint-disable-line @typescript-eslint/no-explicit-any
  const nets: any[] = spec.networks ?? [] // eslint-disable-line @typescript-eslint/no-explicit-any
  const ifaces: any[] = d.vmi?.status?.interfaces ?? [] // eslint-disable-line @typescript-eslint/no-explicit-any
  const conds: any[] = d.vm?.status?.conditions ?? [] // eslint-disable-line @typescript-eslint/no-explicit-any
  return (
    <div className="grid2">
      <div className="card">
        <h2>Details</h2>
        <dl>
          <dt>Status</dt>
          <dd>
            <StatusBadge status={s.status} /> {s.ready && <span className="muted small">ready</span>}
          </dd>
          <dt>Run strategy</dt>
          <dd>{s.runStrategy || '—'}</dd>
          <dt>vCPU / memory</dt>
          <dd>
            {s.cpu || '—'} / {s.memory || '—'}
          </dd>
          <dt>Node</dt>
          <dd>{s.node || '—'}</dd>
          <dt>Guest OS</dt>
          <dd>{s.os || <span className="muted">unknown (no guest agent)</span>}</dd>
          <dt>Created</dt>
          <dd>
            {new Date(s.created).toLocaleString()} <span className="muted">({age(s.created)})</span>
          </dd>
        </dl>
      </div>
      <div className="card">
        <h2>Network</h2>
        <table className="table compact">
          <thead>
            <tr>
              <th>Interface</th>
              <th>Network</th>
              <th>IP</th>
              <th>MAC</th>
            </tr>
          </thead>
          <tbody>
            {nets.map((n) => {
              const i = ifaces.find((x) => x.name === n.name)
              return (
                <tr key={n.name}>
                  <td>{n.name}</td>
                  <td className="muted">{n.pod ? 'pod (masquerade)' : n.multus?.networkName ?? '—'}</td>
                  <td className="mono">{(i?.ipAddresses ?? (i?.ipAddress ? [i.ipAddress] : [])).join(', ') || '—'}</td>
                  <td className="mono">{i?.mac ?? '—'}</td>
                </tr>
              )
            })}
          </tbody>
        </table>
      </div>
      <div className="card">
        <h2>Disks</h2>
        <table className="table compact">
          <thead>
            <tr>
              <th>Name</th>
              <th>Source</th>
            </tr>
          </thead>
          <tbody>
            {disks.map((v) => (
              <tr key={v.name}>
                <td>{v.name}</td>
                <td className="muted">
                  {v.dataVolume
                    ? `DataVolume ${v.dataVolume.name}`
                    : v.persistentVolumeClaim
                      ? `PVC ${v.persistentVolumeClaim.claimName}`
                      : v.containerDisk
                        ? `containerDisk ${v.containerDisk.image}`
                        : v.cloudInitNoCloud || v.cloudInitConfigDrive
                          ? 'cloud-init'
                          : Object.keys(v).filter((k) => k !== 'name')[0]}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <div className="card">
        <h2>Conditions</h2>
        <table className="table compact">
          <tbody>
            {conds.map((c) => (
              <tr key={c.type}>
                <td>{c.type}</td>
                <td className={c.status === 'True' ? 'ok-text' : 'muted'}>{c.status}</td>
                <td className="muted small">{c.message || c.reason || ''}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  )
}

function YamlEditor({ ns, name, yaml, onSaved }: { ns: string; name: string; yaml: string; onSaved: () => void }) {
  const [text, setText] = useState(yaml)
  const [dirty, setDirty] = useState(false)
  const [saving, setSaving] = useState(false)
  useEffect(() => {
    if (!dirty) setText(yaml) // follow live changes until the user edits
  }, [yaml, dirty])
  const save = async () => {
    setSaving(true)
    try {
      await api.replace(ns, name, text)
      toast.ok(`${name} updated (running VMs pick up most changes at next restart)`)
      setDirty(false)
      onSaved()
    } catch (e) {
      toast.err(`Save: ${e instanceof Error ? e.message : e}`)
    } finally {
      setSaving(false)
    }
  }
  return (
    <div className="card">
      <div className="toolbar">
        <span className="muted small">{dirty ? 'Edited — live updates paused' : 'Live'}</span>
        <div className="spacer" />
        <button className="btn" disabled={!dirty} onClick={() => setDirty(false)}>
          Discard
        </button>
        <button className="btn btn-primary" disabled={!dirty || saving} onClick={save}>
          {saving ? 'Saving…' : 'Save'}
        </button>
      </div>
      <textarea
        className="code"
        spellCheck={false}
        value={text}
        onChange={(e) => {
          setText(e.target.value)
          setDirty(true)
        }}
      />
    </div>
  )
}

function Events({ ns, name }: { ns: string; name: string }) {
  const { data, error } = usePoll(() => api.events(ns, name), [ns, name], 5000)
  if (error) return <div className="alert">{error}</div>
  if (!data) return <p className="muted">Loading…</p>
  if (data.length === 0) return <p className="muted">No recent events (events are kept ~1 h).</p>
  return (
    <table className="table compact">
      <thead>
        <tr>
          <th>Age</th>
          <th>Type</th>
          <th>Reason</th>
          <th>Object</th>
          <th>Message</th>
        </tr>
      </thead>
      <tbody>
        {data.map((e, i) => (
          <tr key={i}>
            <td className="muted">{e.time ? age(e.time) : ''}</td>
            <td className={e.type === 'Warning' ? 'warn-text' : 'muted'}>{e.type}</td>
            <td>{e.reason}</td>
            <td className="muted small">{e.object}</td>
            <td>
              {e.message}
              {e.count > 1 && <span className="muted small"> ×{e.count}</span>}
            </td>
          </tr>
        ))}
      </tbody>
    </table>
  )
}
