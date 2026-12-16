import { useQuery } from '@tanstack/react-query';
import { useEffect, useMemo, useState } from 'react';
import { stringify } from 'yaml';
import { IconCpu, IconMenu, IconNetwork, IconPlus, IconMonitor, IconSearch, IconServer, IconX } from './Icons';
import { R, useWatchList } from './k8s';
import { NAD, NetPol, NetworkView, Service } from './Network';
import { Node, NodeDetail, NodeLink, NodesList } from './Nodes';
import { Serial } from './Serial';
import { sizing, tone, VM, VMI } from './vm';
import { TermKind, VmActions } from './actions';
import { VmDetail } from './VmDetail';
import { Vnc } from './Vnc';
import { Wizard } from './Wizard';

type Ctxs = { current: string; contexts: { name: string; cluster: string; namespace: string }[] };

const persist = (k: string, v: string) => localStorage.setItem(`korepilot.${k}`, v);
const restore = (k: string) => localStorage.getItem(`korepilot.${k}`) ?? undefined;

// For now every VM lives in this namespace: no namespace picker.
const ns = 'korepilot-vms';

// Tiny hash router: #/vm/<name>, #/nodes, #/node/<name>; anything else is the VM list.
type Route = { view: 'vms' | 'vm' | 'nodes' | 'node' | 'network' | 'new'; name?: string };
function parseHash(): Route {
  const m = location.hash.match(/^#\/(vm|node|nodes|network|new)(?:\/(.+))?$/);
  if (!m) return { view: 'vms' };
  if (m[1] === 'nodes' || m[1] === 'network' || m[1] === 'new') return { view: m[1] };
  return m[2] ? { view: m[1] as 'vm' | 'node', name: decodeURIComponent(m[2]) } : { view: 'vms' };
}
function useRoute() {
  const [r, setR] = useState(parseHash);
  useEffect(() => {
    const on = () => setR(parseHash());
    addEventListener('hashchange', on);
    return () => removeEventListener('hashchange', on);
  }, []);
  return r;
}

export function App() {
  const ctxs = useQuery({ queryKey: ['contexts'], queryFn: async (): Promise<Ctxs> => (await fetch('/api/contexts')).json() });
  const [ctx, setCtx] = useState<string>();
  const [term, setTerm] = useState<{ ns: string; name: string; kind: TermKind }>();
  const route = useRoute();
  const selected = route.view === 'vm' ? route.name : undefined;
  const [yamlOf, setYamlOf] = useState<VM>();
  const [err, setErr] = useState<string>();
  const [vmFilter, setVmFilter] = useState('');
  const [navOpen, setNavOpen] = useState(false);

  useEffect(() => {
    if (!ctx && ctxs.data) setCtx(restore('ctx') ?? ctxs.data.current);
  }, [ctxs.data, ctx]);

  const vms = useWatchList<VM>(ctx, R.vms, ns);
  const vmis = useWatchList<VMI>(ctx, R.vmis, ns);
  const nodes = useWatchList<Node>(ctx, R.nodes);
  // Network objects are only watched while the Network page is open.
  const netCtx = route.view === 'network' ? ctx : undefined;
  const nads = useWatchList<NAD>(netCtx, R.nads, ns);
  const svcs = useWatchList<Service>(netCtx, R.services, ns);
  const pols = useWatchList<NetPol>(netCtx, R.netpols, ns);

  const vmiBy = useMemo(() => {
    const m = new Map<string, VMI>();
    vmis.data?.items.forEach((i) => m.set(`${i.metadata.namespace}/${i.metadata.name}`, i));
    return m;
  }, [vmis.data]);

  const vmShown = (vms.data?.items ?? []).filter((v) => v.metadata.name.toLowerCase().includes(vmFilter.toLowerCase()));



  return (
    <div className="app">
      <aside className={`sidebar ${navOpen ? 'open' : ''}`}>
        <div className="brand">
          <span className="brand-mark" aria-hidden>
            <IconMonitor width={20} height={20} />
          </span>
          <div>
            <div className="brand-name">KorePilot</div>
            <div className="brand-sub">KubeVirt console</div>
          </div>
        </div>

        <div className="side-head">Context</div>
        <select
          className="side-select"
          value={ctx ?? ''}
          onChange={(e) => (setCtx(e.target.value), persist('ctx', e.target.value))}
        >
          {ctxs.data?.contexts.map((c) => (
            <option key={c.name} value={c.name}>{c.name}</option>
          ))}
        </select>

        <div className="side-head">Workloads</div>
        <div className="onto-list">
          <a className={`onto-item ${route.view.startsWith('vm') ? 'active' : ''}`} href="#/" onClick={() => setNavOpen(false)}>
            <IconServer />
            <span className="truncate">Virtual machines</span>
            {vms.data ? <span className="tag">{vms.data.items.length}</span> : null}
          </a>
        </div>
        <div className="side-head">Infrastructure</div>
        <div className="onto-list grow">
          <a className={`onto-item ${route.view.startsWith('node') ? 'active' : ''}`} href="#/nodes" onClick={() => setNavOpen(false)}>
            <IconCpu />
            <span className="truncate">Nodes</span>
            {nodes.data ? <span className="tag">{nodes.data.items.length}</span> : null}
          </a>
          <a className={`onto-item ${route.view === 'network' ? 'active' : ''}`} href="#/network" onClick={() => setNavOpen(false)}>
            <IconNetwork />
            <span className="truncate">Network</span>
          </a>
          {nodes.error && <div className="side-error">Nodes: {(nodes.error as Error).message}</div>}
        </div>

        <div className="side-foot">{ctxs.error ? 'Backend unreachable' : ctx ? `Cluster · ${ctxs.data?.contexts.find((c) => c.name === ctx)?.cluster ?? ctx}` : 'Loading contexts…'}</div>
      </aside>

      {navOpen && <div className="nav-scrim" onClick={() => setNavOpen(false)} />}

      <div className="main">
        <div className="mobile-bar">
          <button className="icon-btn" onClick={() => setNavOpen(true)} aria-label="Menu"><IconMenu /></button>
          KorePilot
        </div>

        {err && route.view !== 'vms' && (
          <div className="errbar">
            <span>{err}</span>
            <button className="icon-btn" onClick={() => setErr(undefined)} aria-label="Dismiss"><IconX /></button>
          </div>
        )}
        {route.view === 'network' && ctx ? (
          <NetworkView
            ns={ns}
            vms={vms.data?.items ?? []}
            vmis={vmis.data?.items ?? []}
            nads={nads.error ? [] : nads.data?.items}
            svcs={svcs.data?.items}
            pols={pols.data?.items}
          />
        ) : route.view === 'nodes' && ctx ? (
          <NodesList ctx={ctx} nodes={nodes.data?.items} vms={vms.data?.items ?? []} vmis={vmis.data?.items ?? []} />
        ) : route.view === 'node' && ctx ? (
          (() => {
            const n = nodes.data?.items.find((x) => x.metadata.name === route.name);
            if (!n) return <div className="state"><p>{nodes.data ? `Node ${route.name} not found.` : 'Loading…'}</p><a className="btn" href="#/nodes">Back to nodes</a></div>;
            return <NodeDetail ctx={ctx} node={n} vms={vms.data?.items ?? []} vmis={vmis.data?.items ?? []} />;
          })()
        ) : selected && ctx ? (
          (() => {
            const v = vms.data?.items.find((x) => x.metadata.name === selected);
            if (!v) return <div className="state"><p>{vms.data ? `VirtualMachine ${selected} not found.` : 'Loading…'}</p><button className="btn" onClick={() => (location.hash = '')}>Back to the list</button></div>;
            return (
              <VmDetail
                ctx={ctx}
                vm={v}
                vmi={vmiBy.get(`${v.metadata.namespace}/${v.metadata.name}`)}
                onBack={() => (location.hash = '')}
                onError={setErr}
                onTerm={(kind) => setTerm({ ns: v.metadata.namespace!, name: v.metadata.name, kind })}
                onYaml={() => setYamlOf(v)}
              />
            );
          })()
        ) : (
        <div className="browser">
          <div className="browser-head">
            <div className="page-title">
              <h1>Virtual machines</h1>
                          </div>
            <div className="toolbar">
              <label className="search small">
                <IconSearch />
                <input placeholder="Filter VMs" value={vmFilter} onChange={(e) => setVmFilter(e.target.value)} />
              </label>
              <button className="btn btn-primary" onClick={() => (location.hash = '#/new')} disabled={!ctx}><IconPlus /> New VM</button>
            </div>
          </div>

          {err && (
            <div className="errbar">
              <span>{err}</span>
              <button className="icon-btn" onClick={() => setErr(undefined)} aria-label="Dismiss"><IconX /></button>
            </div>
          )}

          <div className="table-wrap">
            {vms.error ? (
              <div className="state"><p>VMs: {(vms.error as Error).message}</p><p>Is KubeVirt installed on this cluster?</p></div>
            ) : !vms.data ? (
              <div className="state"><p>Loading…</p></div>
            ) : vmShown.length === 0 ? (
              <div className="state">
                <IconServer width={28} height={28} />
                <p>No VirtualMachines{vmFilter ? ` matching “${vmFilter}”` : ''}.</p>
              </div>
            ) : (
              <table className="objects">
                <thead>
                  <tr>
                    <th>Name</th>
                    <th>Status</th>
                    <th className="col-num">CPU</th>
                    <th className="col-num">Memory</th>
                    <th className="hide-sm">Node</th>
                    <th className="hide-sm">IP</th>
                    <th className="hide-sm">Run strategy</th>
                    <th className="col-actions" />
                  </tr>
                </thead>
                <tbody>
                  {vmShown.map((v) => {
                    const vmi = vmiBy.get(`${v.metadata.namespace}/${v.metadata.name}`);
                    const st = v.status?.printableStatus ?? '-';
                    const running = vmi?.status?.phase === 'Running' || st === 'Running';
                    const size = sizing(v, vmi);
                    return (
                      <tr key={v.metadata.uid}>
                        <td>
                          <button className="name" onClick={() => (location.hash = `#/vm/${encodeURIComponent(v.metadata.name)}`)}>
                            <IconServer />
                            <span className="truncate">{v.metadata.name}</span>
                          </button>
                        </td>
                        <td><span className={`pill ${tone(st)}`}>{st}</span></td>
                        <td className="col-num" title={size.it ? `instancetype ${size.it}` : undefined}>
                          {size.cpu !== undefined ? `${size.cpu} vCPU` : <span className="muted">{size.it ?? '—'}</span>}
                        </td>
                        <td className="col-num">{size.mem ?? <span className="muted">{size.it ? '' : '—'}</span>}</td>
                        <td className="hide-sm"><NodeLink name={vmi?.status?.nodeName} /></td>
                        <td className="hide-sm mono">{vmi?.status?.interfaces?.[0]?.ipAddress ?? ''}</td>
                        <td className="hide-sm muted">{v.spec?.runStrategy ?? (v.spec?.running ? 'Always (running)' : 'Halted (running)')}</td>
                        <td className="col-actions">
                          <VmActions
                            ctx={ctx!}
                            vm={v}
                            vmi={vmi}
                            compact
                            onError={setErr}
                            onTerm={(kind) => setTerm({ ns: v.metadata.namespace!, name: v.metadata.name, kind })}
                            onYaml={() => setYamlOf(v)}
                          />
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            )}
          </div>

          <div className="browser-foot">
            {vmShown.length} VM{vmShown.length === 1 ? '' : 's'}
            {' · '}
            {vmShown.filter((v) => v.status?.printableStatus === 'Running').length} running
          </div>
        </div>
        )}
      </div>

      {/* wait for the VM list: the wizard derives the next free name / MAC / IP from it */}
      {route.view === 'new' && ctx && vms.data && (
        <Wizard
          ctx={ctx}
          ns={ns}
          vms={vms.data?.items ?? []}
          nodes={nodes.data?.items ?? []}
          onClose={() => (location.hash = '#/')}
          onCreated={(name) => (location.hash = `#/vm/${encodeURIComponent(name)}`)}
        />
      )}
      {term && ctx && term.kind === 'vnc' && <Vnc ctx={ctx} ns={term.ns} name={term.name} onClose={() => setTerm(undefined)} />}
      {term && ctx && term.kind === 'serial' && <Serial ctx={ctx} ns={term.ns} name={term.name} onClose={() => setTerm(undefined)} />}
      {yamlOf && (
        <div className="drawer-backdrop" onClick={() => setYamlOf(undefined)}>
          <div className="drawer" onClick={(e) => e.stopPropagation()}>
            <div className="drawer-head">
              <div className="drawer-title">
                <h2>{yamlOf.metadata.name}</h2>
                <div className="key-line">{yamlOf.apiVersion} · {yamlOf.kind} · {yamlOf.metadata.namespace}</div>
              </div>
              <button className="icon-btn" onClick={() => setYamlOf(undefined)} aria-label="Close"><IconX /></button>
            </div>
            <pre className="code">{stringify({ ...yamlOf, metadata: { ...yamlOf.metadata, managedFields: undefined } })}</pre>
          </div>
        </div>
      )}
    </div>
  );
}
