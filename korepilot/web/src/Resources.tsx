import { useMemo, useState, type ReactNode } from 'react'
import { api } from './api'
import { age, usePoll } from './hooks'

/** "527958372Ki" / "16Gi" / "1073741824" → "503 GiB" */
export function gib(q: string): string {
  const m = /^(\d+(?:\.\d+)?)([KMGTE]i?)?$/.exec(q ?? '')
  if (!m) return q || '—'
  const mult: Record<string, number> = { '': 1, K: 1e3, M: 1e6, G: 1e9, T: 1e12, Ki: 1024, Mi: 1024 ** 2, Gi: 1024 ** 3, Ti: 1024 ** 4 }
  const g = (parseFloat(m[1]) * (mult[m[2] ?? ''] ?? 1)) / 1024 ** 3
  return g >= 100 ? `${Math.round(g)} GiB` : `${g.toFixed(1)} GiB`
}

function Page({ title, count, children, filter }: { title: string; count?: number; children: ReactNode; filter?: [string, (v: string) => void] }) {
  return (
    <section>
      <div className="toolbar">
        <h1>
          {title} {count !== undefined && <span className="muted small">{count}</span>}
        </h1>
        <div className="spacer" />
        {filter && <input className="search" placeholder="Filter…" value={filter[0]} onChange={(e) => filter[1](e.target.value)} />}
      </div>
      {children}
    </section>
  )
}

function State({ error, loading, empty }: { error?: string; loading: boolean; empty: boolean }) {
  if (error) return <div className="alert">{error}</div>
  if (loading) return <p className="muted">Loading…</p>
  if (empty) return <div className="empty">Nothing here yet.</div>
  return null
}

const match = (q: string, ...fields: (string | undefined)[]) => {
  const s = q.trim().toLowerCase()
  return !s || fields.some((f) => (f ?? '').toLowerCase().includes(s))
}

export function DisksPage({ ns }: { ns: string }) {
  const { data, error, loading } = usePoll(() => api.dataVolumes(ns), [ns], 5000)
  const [q, setQ] = useState('')
  const rows = useMemo(() => (data ?? []).filter((d) => match(q, d.name, d.namespace, d.vm, d.storageClass)), [data, q])
  return (
    <Page title="Disks" count={data?.length} filter={[q, setQ]}>
      <State error={error} loading={loading && !data} empty={!!data && data.length === 0} />
      {rows.length > 0 && (
        <table className="table">
          <thead>
            <tr>
              <th>Name</th>
              {!ns && <th>Namespace</th>}
              <th>Used by</th>
              <th>Status</th>
              <th className="num">Size</th>
              <th>Storage class</th>
              <th>Source</th>
              <th className="num">Age</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((d) => {
              const pct = parseFloat(d.progress)
              const done = d.phase === 'Succeeded'
              return (
                <tr key={d.namespace + '/' + d.name}>
                  <td>{d.name}</td>
                  {!ns && <td className="muted">{d.namespace}</td>}
                  <td>{d.vm ? <a href={`#/vm/${encodeURIComponent(d.namespace)}/${encodeURIComponent(d.vm)}`}>{d.vm}</a> : <span className="muted">—</span>}</td>
                  <td>
                    <span className={`badge badge-${done ? 'ok' : /Fail|Error/.test(d.phase) ? 'err' : 'busy'}`}>{done ? 'Ready' : d.phase || 'Pending'}</span>
                    {!done && !isNaN(pct) && (
                      <span className="progress" title={d.progress}>
                        <span style={{ width: `${pct}%` }} />
                      </span>
                    )}
                  </td>
                  <td className="num">{d.size || '—'}</td>
                  <td className="muted">{d.storageClass || 'default'}</td>
                  <td className="muted">{d.source}</td>
                  <td className="num muted">{age(d.created)}</td>
                </tr>
              )
            })}
          </tbody>
        </table>
      )}
    </Page>
  )
}

export function NetworksPage({ ns }: { ns: string }) {
  const { data, error, loading } = usePoll(() => api.networks(ns), [ns], 15000)
  return (
    <Page title="Networks" count={data ? data.length + 1 : undefined}>
      <State error={error} loading={loading && !data} empty={false} />
      {data && (
        <table className="table">
          <thead>
            <tr>
              <th>Name</th>
              {!ns && <th>Namespace</th>}
              <th>Type</th>
              <th>Host device</th>
              <th className="num">VLAN</th>
            </tr>
          </thead>
          <tbody>
            <tr>
              <td>pod network</td>
              {!ns && <td className="muted">(all)</td>}
              <td className="muted">masquerade (NAT)</td>
              <td className="muted">cluster CNI</td>
              <td className="num muted">—</td>
            </tr>
            {data.map((n) => (
              <tr key={n.namespace + '/' + n.name}>
                <td>{n.name}</td>
                {!ns && <td className="muted">{n.namespace}</td>}
                <td>{n.type || '—'}</td>
                <td className="mono">{n.device || '—'}</td>
                <td className="num">{n.vlan ?? '—'}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </Page>
  )
}

export function StorageClassesPage() {
  const { data, error, loading } = usePoll(() => api.storageClasses(), [], 30000)
  return (
    <Page title="Storage classes" count={data?.length}>
      <State error={error} loading={loading && !data} empty={!!data && data.length === 0} />
      {data && data.length > 0 && (
        <table className="table">
          <thead>
            <tr>
              <th>Name</th>
              <th>Provisioner</th>
              <th />
            </tr>
          </thead>
          <tbody>
            {data.map((s) => (
              <tr key={s.name}>
                <td>{s.name}</td>
                <td className="mono">{s.provisioner}</td>
                <td>{s.default && <span className="badge badge-busy">default</span>}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </Page>
  )
}

export function NodesPage() {
  const { data, error, loading } = usePoll(() => api.nodes(), [], 10000)
  return (
    <Page title="Nodes" count={data?.length}>
      <State error={error} loading={loading && !data} empty={!!data && data.length === 0} />
      {data && data.length > 0 && (
        <table className="table">
          <thead>
            <tr>
              <th>Name</th>
              <th>Status</th>
              <th>Roles</th>
              <th>VMs</th>
              <th>IP</th>
              <th className="num">CPU</th>
              <th className="num">Memory</th>
              <th>Kubernetes</th>
              <th>OS / kernel</th>
              <th className="num">Age</th>
            </tr>
          </thead>
          <tbody>
            {data.map((n) => (
              <tr key={n.name}>
                <td>{n.name}</td>
                <td>
                  <span className={`badge badge-${n.ready ? 'ok' : 'err'}`}>{n.ready ? 'Ready' : 'NotReady'}</span>
                  {n.unschedulable && <span className="badge badge-warn">cordoned</span>}
                </td>
                <td className="muted">{n.roles.filter((r) => r !== 'master').join(', ') || 'worker'}</td>
                <td>{n.vmSchedulable ? <span className="ok-text">✓ schedulable</span> : <span className="muted">no</span>}</td>
                <td className="mono">{n.ip}</td>
                <td className="num">{n.cpu}</td>
                <td className="num">{gib(n.memory)}</td>
                <td className="muted">{n.kubelet}</td>
                <td className="muted small">
                  {n.os}
                  <br />
                  {n.kernel} · {n.arch}
                </td>
                <td className="num muted">{age(n.created)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </Page>
  )
}
