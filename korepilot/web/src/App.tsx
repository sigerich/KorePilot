import { api } from './api'
import { CreateVM } from './CreateVM'
import { usePoll, useRoute, useStored } from './hooks'
import { DisksPage, NetworksPage, NodesPage, StorageClassesPage } from './Resources'
import { Sidebar, type Section } from './Sidebar'
import { ThemeToggle } from './ThemeToggle'
import { Toasts } from './toast'
import { VMDetail } from './VMDetail'
import { VMList } from './VMList'

export const PRODUCT = 'KorePilot' // product name shown in the sidebar (rename freely)

// Routes: #/vms  #/vm/<ns>/<name>[/<tab>]  #/create  #/disks  #/storage  #/networks  #/nodes
export function App() {
  const route = useRoute()
  const info = usePoll(() => api.info(), [], 30000)
  const nss = usePoll(() => api.namespaces(), [], 30000)
  const [ns, setNs] = useStored('korepilot.namespace', '')
  const [collapsed, setCollapsed] = useStored('korepilot.sidebar', '')
  const defaultNs = ns || info.data?.namespace || 'default'

  let page
  let section: Section = 'vms'
  let nsScoped = true // namespace picker meaningful on this page
  switch (route[0]) {
    case 'vm':
      page = route[1] && route[2] ? <VMDetail key={route[1] + '/' + route[2]} ns={route[1]} name={route[2]} tab={route[3]} /> : <VMList ns={ns} />
      break
    case 'create':
      page = <CreateVM defaultNs={defaultNs} namespaces={nss.data ?? []} />
      break
    case 'disks':
      section = 'disks'
      page = <DisksPage ns={ns} />
      break
    case 'storage':
      section = 'storage'
      nsScoped = false
      page = <StorageClassesPage />
      break
    case 'networks':
      section = 'networks'
      page = <NetworksPage ns={ns} />
      break
    case 'nodes':
      section = 'nodes'
      nsScoped = false
      page = <NodesPage />
      break
    default:
      page = <VMList ns={ns} />
  }

  const i = info.data
  return (
    <div className="layout">
      <Sidebar active={section} collapsed={collapsed === '1'} onToggle={() => setCollapsed(collapsed === '1' ? '' : '1')} product={PRODUCT} />
      <div className="content">
        <header className="topbar">
          <label className={nsScoped ? 'ns-picker' : 'ns-picker disabled'} title={nsScoped ? '' : 'Cluster-wide resource'}>
            Namespace
            <select value={ns} disabled={!nsScoped} onChange={(e) => setNs(e.target.value)}>
              <option value="">All namespaces</option>
              {(nss.data ?? []).map((n) => (
                <option key={n}>{n}</option>
              ))}
            </select>
          </label>
          <div className="spacer" />
          {i && (
            <span className="cluster" title={`${i.server}\nuser: ${i.user}`}>
              <span className={`dot ${i.error ? 'dot-disconnected' : 'dot-connected'}`} />
              {i.context}
              <span className="muted">
                {' '}
                · k8s {i.kubernetes ?? '?'} · KubeVirt {i.kubevirt ?? 'not found'}
                {i.cdi ? ` · CDI ${i.cdi}` : ''}
              </span>
            </span>
          )}
          <ThemeToggle />
        </header>
        {info.error && <div className="alert banner">Backend unreachable: {info.error}</div>}
        {i?.error && <div className="alert banner">Kubernetes API: {i.error}</div>}
        <main>{page}</main>
      </div>
      <Toasts />
    </div>
  )
}
