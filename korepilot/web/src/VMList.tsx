import { useMemo, useState } from 'react'
import { api } from './api'
import { age, go, usePoll } from './hooks'
import { StatusBadge, VMActions } from './VMActions'

export function VMList({ ns }: { ns: string }) {
  const { data, error, loading, reload } = usePoll(() => api.vms(ns), [ns], 3000)
  const [q, setQ] = useState('')
  const rows = useMemo(() => {
    const s = q.trim().toLowerCase()
    return (data ?? []).filter(
      (v) => !s || v.name.includes(s) || v.namespace.includes(s) || v.ips.some((ip) => ip.includes(s)) || (v.node ?? '').includes(s),
    )
  }, [data, q])
  const running = (data ?? []).filter((v) => v.status === 'Running').length

  return (
    <section>
      <div className="toolbar">
        <h1>
          Virtual machines{' '}
          {data && (
            <span className="muted small">
              {running} running / {data.length}
            </span>
          )}
        </h1>
        <div className="spacer" />
        <input className="search" placeholder="Filter: name, IP, node…" value={q} onChange={(e) => setQ(e.target.value)} />
        <button className="btn btn-primary" onClick={() => go('create')}>
          + Create VM
        </button>
      </div>
      {error && <div className="alert">{error}</div>}
      {loading && !data && <p className="muted">Loading…</p>}
      {data && data.length === 0 && (
        <div className="empty">
          <p>No virtual machine{ns ? ` in ${ns}` : ''}.</p>
          <button className="btn btn-primary" onClick={() => go('create')}>
            Create one
          </button>
        </div>
      )}
      {rows.length > 0 && (
        <table className="table">
          <thead>
            <tr>
              <th>Name</th>
              {!ns && <th>Namespace</th>}
              <th>Status</th>
              <th>Node</th>
              <th>IP</th>
              <th className="num">vCPU</th>
              <th className="num">Memory</th>
              <th>OS</th>
              <th className="num">Age</th>
              <th />
            </tr>
          </thead>
          <tbody>
            {rows.map((v) => (
              <tr key={v.namespace + '/' + v.name} className="clickable" onClick={() => go('vm', v.namespace, v.name)}>
                <td>
                  <a href={`#/vm/${encodeURIComponent(v.namespace)}/${encodeURIComponent(v.name)}`} onClick={(e) => e.stopPropagation()}>
                    {v.name}
                  </a>
                </td>
                {!ns && <td className="muted">{v.namespace}</td>}
                <td>
                  <StatusBadge status={v.status} />
                </td>
                <td className="muted">{v.node ?? '—'}</td>
                <td className="mono">{v.ips.join(', ') || '—'}</td>
                <td className="num">{v.cpu || '—'}</td>
                <td className="num">{v.memory || '—'}</td>
                <td className="muted ellipsis">{v.os ?? ''}</td>
                <td className="num muted">{age(v.created)}</td>
                <td className="right">
                  <VMActions vm={v} full={false} onDone={reload} />
                  {v.status === 'Running' && (
                    <button
                      className="btn"
                      onClick={(e) => {
                        e.stopPropagation()
                        go('vm', v.namespace, v.name, 'vnc')
                      }}
                    >
                      Console
                    </button>
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </section>
  )
}
