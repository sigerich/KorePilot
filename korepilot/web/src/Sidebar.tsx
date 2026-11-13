import type { ReactNode } from 'react'

// Left navigation. Add a resource: one entry here + one route in App.tsx.
export type Section = 'vms' | 'disks' | 'storage' | 'networks' | 'nodes'

const I = ({ d }: { d: ReactNode }) => (
  <svg className="nav-icon" width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
    {d}
  </svg>
)

const icons: Record<string, ReactNode> = {
  vms: <I d={<><rect x="3" y="4" width="18" height="12" rx="2" /><path d="M8 20h8M12 16v4" /></>} />,
  disks: <I d={<><ellipse cx="12" cy="6" rx="8" ry="3" /><path d="M4 6v12c0 1.7 3.6 3 8 3s8-1.3 8-3V6M4 12c0 1.7 3.6 3 8 3s8-1.3 8-3" /></>} />,
  storage: <I d={<><path d="M12 3 2 8l10 5 10-5z" /><path d="m2 13 10 5 10-5M2 17.5 12 22.5l10-5" /></>} />,
  networks: <I d={<><circle cx="12" cy="5" r="2.5" /><circle cx="5" cy="19" r="2.5" /><circle cx="19" cy="19" r="2.5" /><path d="M12 7.5v4M12 11.5 6.5 17M12 11.5l5.5 5.5" /></>} />,
  nodes: <I d={<><rect x="3" y="3" width="18" height="7" rx="1.5" /><rect x="3" y="14" width="18" height="7" rx="1.5" /><path d="M7 6.5h4M7 17.5h4" /></>} />,
  snapshots: <I d={<><path d="M4 8h3l2-3h6l2 3h3v11H4z" /><circle cx="12" cy="13" r="3.5" /></>} />,
  templates: <I d={<><rect x="4" y="3" width="16" height="18" rx="2" /><path d="M8 8h8M8 12h8M8 16h5" /></>} />,
  images: <I d={<><rect x="3" y="4" width="18" height="16" rx="2" /><circle cx="9" cy="10" r="2" /><path d="m21 16-5-5-9 9" /></>} />,
  collapse: <I d={<path d="M15 6l-6 6 6 6" />} />,
  expand: <I d={<path d="M9 6l6 6-6 6" />} />,
}

type Item = { id: string; label: string; soon?: boolean }
const GROUPS: { title: string; items: Item[] }[] = [
  { title: 'Compute', items: [{ id: 'vms', label: 'Virtual machines' }, { id: 'templates', label: 'Templates', soon: true }] },
  {
    title: 'Storage',
    items: [
      { id: 'disks', label: 'Disks' },
      { id: 'images', label: 'Images', soon: true },
      { id: 'snapshots', label: 'Snapshots', soon: true },
      { id: 'storage', label: 'Storage classes' },
    ],
  },
  { title: 'Network', items: [{ id: 'networks', label: 'Networks' }] },
  { title: 'Cluster', items: [{ id: 'nodes', label: 'Nodes' }] },
]

export function Sidebar({ active, collapsed, onToggle, product }: { active: Section; collapsed: boolean; onToggle: () => void; product: string }) {
  return (
    <aside className={collapsed ? 'sidebar collapsed' : 'sidebar'}>
      <a href="#/vms" className="brand" title={product}>
        <svg width="24" height="24" viewBox="0 0 32 32" aria-hidden>
          <rect width="32" height="32" rx="7" fill="currentColor" />
          <rect x="7" y="9" width="18" height="12" rx="2" fill="none" stroke="var(--panel)" strokeWidth="2.5" />
          <path d="M12 25h8" stroke="var(--panel)" strokeWidth="2.5" strokeLinecap="round" />
        </svg>
        <span className="label">{product}</span>
      </a>
      <nav>
        {GROUPS.map((g) => (
          <div key={g.title} className="nav-group">
            <div className="nav-title">{g.title}</div>
            {g.items.map((it) =>
              it.soon ? (
                <span key={it.id} className="nav-item soon" title={`${it.label} — coming soon`}>
                  {icons[it.id]}
                  <span className="label">{it.label}</span>
                  <span className="tag label">soon</span>
                </span>
              ) : (
                <a key={it.id} href={`#/${it.id}`} className={active === it.id ? 'nav-item active' : 'nav-item'} title={it.label}>
                  {icons[it.id]}
                  <span className="label">{it.label}</span>
                </a>
              ),
            )}
          </div>
        ))}
      </nav>
      <button className="nav-item collapse-btn" onClick={onToggle} title={collapsed ? 'Expand' : 'Collapse'}>
        {collapsed ? icons.expand : icons.collapse}
        <span className="label">Collapse</span>
      </button>
    </aside>
  )
}
