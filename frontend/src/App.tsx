import { useQuery, useQueryClient } from '@tanstack/react-query';
import { lazy, Suspense, useEffect, useMemo, useState } from 'react';
import { IconArchive, IconCamera, IconClock, IconCpu, IconCube, IconDisk, IconFolder, IconImage, IconLayers, IconMenu, IconNetwork, IconPlus, IconMonitor, IconSearch, IconServer, IconX } from './Icons';
import { k8s, R, resPath, useWatchList } from './k8s';
import { NAD, NetPol, NetworkView, Service } from './Network';
import { Node, NodeDetail, NodeLink, NodesList } from './Nodes';
import { Serial } from './Serial';
import { DV, StorageView } from './Storage';
import { ArtifactsView } from './Artifacts';
import { ImagesView } from './Images';
import { AboutDialog, useAbout } from './About';
import { InstanceType, InstanceTypesView, Preference } from './InstanceTypes';
import { restoreRes, snapRes, SnapshotsView, TakeSnapshot, useSnapshotApi, VMRestore, VMSnap } from './Snapshots';
import { sizing, tone, VM, VMI, devicesOf, devLabel, pendingRestart } from './vm';
import { TermKind, VmActions } from './actions';
import { VmDetail } from './VmDetail';
import { Vnc } from './Vnc';
import { Wizard } from './Wizard';
import { K8sNetwork } from './K8sNetwork';
import { KIND_LIST, KINDS, parseWorkload, WorkloadsView } from './Workloads';
import { HelpLink, ThemeSwitch } from './ui';
import { hasTag, tagsOf, tagText } from './tags';

// the user guide (and its Markdown) is its own chunk, loaded on first visit
const HelpView = lazy(() => import('./Help'));
import { LANGS, setLang, t, useLang } from './i18n';
import { AuthInfo, Login } from './Login';
import { UNAUTHORIZED } from './k8s';
import { BackupsView } from './Backups';
import { YamlDrawer } from './YamlDrawer';

type Ctxs = { current: string; contexts: { name: string; cluster: string; namespace: string }[]; vmNamespace?: string; auth?: AuthInfo };
const contextsQuery = { queryKey: ['contexts'], queryFn: async (): Promise<Ctxs> => (await fetch('/api/contexts')).json() };

/** Token mode: the login screen until the backend has a valid token; then the console. */
export function App() {
  const qc = useQueryClient();
  const ctxs = useQuery(contextsQuery);
  useEffect(() => {
    // a 401 from the API (token expired / revoked): re-check, which shows the login screen again
    const on = () => qc.invalidateQueries({ queryKey: ['contexts'] });
    addEventListener(UNAUTHORIZED, on);
    return () => removeEventListener(UNAUTHORIZED, on);
  }, [qc]);
  const auth = ctxs.data?.auth;
  if (auth?.mode === 'token' && !auth.authenticated) {
    // drop everything cached under the previous identity, then load the console
    return <Login hint={auth.hint} passwordLogin={auth.passwordLogin} onDone={() => (qc.removeQueries({ predicate: (q) => q.queryKey[0] !== 'contexts' }), qc.invalidateQueries({ queryKey: ['contexts'] }))} />;
  }
  return <Console />;
}


const persist = (k: string, v: string) => localStorage.setItem(`korepilot.${k}`, v);
const restore = (k: string) => localStorage.getItem(`korepilot.${k}`) ?? undefined;


// Tiny hash router: #/vm/<name>, #/nodes, #/node/<name>, #/k8s/<kind>[/<namespace>/<name>], #/help/<section>;
// anything else is the VM list.
type Route = { view: 'vms' | 'vm' | 'nodes' | 'node' | 'network' | 'storage' | 'images' | 'artifacts' | 'snapshots' | 'backups' | 'instancetypes' | 'new' | 'k8s' | 'help'; name?: string };
function parseHash(): Route {
  const m = location.hash.match(/^#\/(vm|node|nodes|network|storage|images|artifacts|snapshots|backups|instancetypes|new|k8s|help)(?:\/(.+))?$/);
  if (!m) return { view: 'vms' };
  if (m[1] === 'new' || m[1] === 'k8s' || m[1] === 'help' || m[1] === 'artifacts') return { view: m[1], name: m[2] && decodeURIComponent(m[2]) };
  if (m[1] === 'nodes' || m[1] === 'network' || m[1] === 'storage' || m[1] === 'images' || m[1] === 'snapshots' || m[1] === 'backups' || m[1] === 'instancetypes') return { view: m[1] };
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

function Console() {
  const qc = useQueryClient();
  const ctxs = useQuery(contextsQuery);
  const [ctx, setCtx] = useState<string>();
  // The VM pages show one namespace. A tenant user (scoped) gets their tenant's, with no picker, doesn't see
  // nodes, and sees the Kubernetes side of that namespace only. Anyone else starts on the backend's (-vm-namespace, Helm loginAccount.vmNamespace)
  // and, when allowed to list namespaces, picks another in the sidebar (remembered in this browser).
  const scoped = !!ctxs.data?.auth?.scoped;
  const [pickedNs, setPickedNs] = useState(() => restore('vmns'));
  const ns = (!scoped && pickedNs) || ctxs.data?.vmNamespace || 'korepilot-vms';
  const nsList = useQuery({
    queryKey: ['namespaces', ctx],
    enabled: !!ctx && !scoped,
    retry: false,
    queryFn: () => k8s<{ items: { metadata: { name: string } }[] }>(ctx!, resPath(R.namespaces)).then((l) => l.items.map((n) => n.metadata.name)),
  });
  const [term, setTerm] = useState<{ ns: string; name: string; kind: TermKind }>();
  const asked = useRoute();
  // a tenant user following an old link to the nodes lands on the VM list
  const route: Route = scoped && (asked.view === 'backups' || asked.view === 'nodes' || asked.view === 'node') ? { view: 'vms' } : asked;
  const selected = route.view === 'vm' ? route.name : undefined;
  const [yamlOf, setYamlOf] = useState<VM>();
  const [err, setErr] = useState<string>();
  const [vmFilter, setVmFilter] = useState('');
  const [tagFilter, setTagFilter] = useState(''); // "web" or "env=prod"; '' = every VM
  const [navOpen, setNavOpen] = useState(false);
  const [aboutOpen, setAboutOpen] = useState(false);
  const about = useAbout();
  const lang = useLang();

  useEffect(() => {
    if (!ctx && ctxs.data) setCtx(ctxs.data.contexts.some((c) => c.name === restore('ctx')) ? restore('ctx') : ctxs.data.current);
  }, [ctxs.data, ctx]);

  // Two sides, switched at the top of the sidebar: virtualization and plain Kubernetes workloads.
  // Help belongs to both, so it keeps the side it was opened from.
  const [lastSide, setLastSide] = useState<'virt' | 'k8s'>('virt');
  const side = route.view === 'help' ? lastSide : route.view === 'k8s' ? 'k8s' : 'virt';
  useEffect(() => setLastSide(side), [side]);
  const workload = parseWorkload(route.view === 'k8s' ? route.name : undefined);
  const k8sNet = route.view === 'k8s' && route.name?.split('/')[0] === 'network'; // #/k8s/network

  // The Kubernetes side loads its own data (Workloads.tsx): these three streams stop while it is open.
  const virtCtx = side === 'virt' ? ctx : undefined;
  const vms = useWatchList<VM>(virtCtx, R.vms, ns);
  const vmis = useWatchList<VMI>(virtCtx, R.vmis, ns);
  const nodes = useWatchList<Node>(scoped ? undefined : virtCtx, R.nodes);
  // Network objects are only watched while the Network page is open.
  const netCtx = route.view === 'network' ? ctx : undefined;
  const nads = useWatchList<NAD>(netCtx, R.nads, ns);
  const svcs = useWatchList<Service>(netCtx, R.services, ns);
  const pols = useWatchList<NetPol>(netCtx, R.netpols, ns);
  // DataVolumes likewise, only on the Storage and Images pages.
  const dvs = useWatchList<DV>(route.view === 'storage' || route.view === 'images' ? ctx : undefined, R.dvs, ns);
  // Instancetypes and preferences (cluster-wide and the namespace's own), only on their page.
  const itCtx = route.view === 'instancetypes' ? ctx : undefined;
  const clusterTypes = useWatchList<InstanceType>(itCtx, R.clusterInstancetypes);
  const nsTypes = useWatchList<InstanceType>(itCtx, R.instancetypes, ns);
  const clusterPrefs = useWatchList<Preference>(itCtx, R.clusterPreferences);
  const nsPrefs = useWatchList<Preference>(itCtx, R.preferences, ns);
  // Snapshots: on the Snapshots page and on a VM's page (its Snapshots card); restores only on the page.
  const snapApi = useSnapshotApi(ctx);
  const sv = snapApi.version ?? 'v1beta1';
  const snaps = useWatchList<VMSnap>(snapApi.version && (route.view === 'snapshots' || route.view === 'vm') ? ctx : undefined, snapRes(sv), ns);
  const restores = useWatchList<VMRestore>(snapApi.version && route.view === 'snapshots' ? ctx : undefined, restoreRes(sv), ns);
  const [snapOf, setSnapOf] = useState<{ vm?: VM }>();
  const takeSnap = snapApi.version ? (vm?: VM) => setSnapOf({ vm }) : undefined;

  const vmiBy = useMemo(() => {
    const m = new Map<string, VMI>();
    vmis.data?.items.forEach((i) => m.set(`${i.metadata.namespace}/${i.metadata.name}`, i));
    return m;
  }, [vmis.data]);

  const vmShown = (vms.data?.items ?? []).filter((v) => v.metadata.name.toLowerCase().includes(vmFilter.toLowerCase()) && (!tagFilter || hasTag(v, tagFilter)));
  // every tag on the namespace's VMs, for the tag filter
  const allTags = useMemo(() => [...new Set((vms.data?.items ?? []).flatMap((v) => tagsOf(v).map(tagText)))].sort(), [vms.data]);



  return (
    <div className="app">
      <aside className={`sidebar ${navOpen ? 'open' : ''}`}>
        <div className="brand">
          <span className="brand-mark" aria-hidden>
            <IconMonitor width={20} height={20} />
          </span>
          <div>
            <div className="brand-name">KorePilot</div>
            <div className="brand-sub">{t('KubeVirt console')}</div>
          </div>
        </div>

        <div className="side-head">{t('Context')}</div>
        <select
          className="side-select"
          value={ctx ?? ''}
          onChange={(e) => (setCtx(e.target.value), persist('ctx', e.target.value))}
        >
          {ctxs.data?.contexts.map((c) => (
            <option key={c.name} value={c.name}>{c.name}</option>
          ))}
        </select>

        {!scoped && side === 'virt' && nsList.data && (
          <>
            <div className="side-head">{t('VM namespace')}</div>
            <select
              className="side-select"
              value={ns}
              onChange={(e) => {
                setPickedNs(e.target.value);
                persist('vmns', e.target.value);
                if (route.view === 'vm') location.hash = '#/'; // that VM is in the namespace left behind
              }}
            >
              {!nsList.data.includes(ns) && <option value={ns}>{ns}</option>}
              {nsList.data.map((n) => <option key={n} value={n}>{n}</option>)}
            </select>
          </>
        )}

        <nav className="side-seg" aria-label={t('View')}>
          <a className={side === 'virt' ? 'active' : ''} aria-current={side === 'virt'} href="#/">{t('Virtualization')}</a>
          <a className={side === 'k8s' ? 'active' : ''} aria-current={side === 'k8s'} href="#/k8s/deployments">Kubernetes</a>
        </nav>

        {side === 'k8s' ? (
        <>
        <div className="side-head">{t('Workloads')}</div>
        <div className="onto-list">
          {KIND_LIST.map((k) => (
            <a key={k} className={`onto-item ${route.view === 'k8s' && !k8sNet && workload.kind === k ? 'active' : ''}`} href={`#/k8s/${k}`} onClick={() => setNavOpen(false)}>
              {k === 'jobs' || k === 'cronjobs' ? <IconClock /> : k === 'pods' ? <IconCube /> : <IconLayers />}
              <span className="truncate">{KINDS[k].label}</span>
            </a>
          ))}
        </div>
        <div className="side-head">{t('Network')}</div>
        <div className="onto-list grow">
          <a className={`onto-item ${k8sNet ? 'active' : ''}`} href="#/k8s/network" onClick={() => setNavOpen(false)}>
            <IconNetwork />
            <span className="truncate">{t('Services & gateways')}</span>
          </a>
        </div>
        </>
        ) : (
        <>
        <div className="side-head">{t('Workloads')}</div>
        <div className="onto-list">
          <a className={`onto-item ${route.view.startsWith('vm') ? 'active' : ''}`} href="#/" onClick={() => setNavOpen(false)}>
            <IconServer />
            <span className="truncate">{t('Virtual machines')}</span>
            {vms.data ? <span className="tag">{vms.data.items.length}</span> : null}
          </a>
          <a className={`onto-item ${route.view === 'snapshots' ? 'active' : ''}`} href="#/snapshots" onClick={() => setNavOpen(false)}>
            <IconCamera />
            <span className="truncate">{t('Snapshots')}</span>
          </a>
          {!scoped && (
            <a className={`onto-item ${route.view === 'backups' ? 'active' : ''}`} href="#/backups" onClick={() => setNavOpen(false)}>
              <IconArchive />
              <span className="truncate">{t('Backups')}</span>
            </a>
          )}
        </div>
        <div className="side-head">{t('Infrastructure')}</div>
        <div className="onto-list grow">
          {!scoped && (
            <a className={`onto-item ${route.view.startsWith('node') ? 'active' : ''}`} href="#/nodes" onClick={() => setNavOpen(false)}>
              <IconCpu />
              <span className="truncate">{t('Nodes')}</span>
              {nodes.data ? <span className="tag">{nodes.data.items.length}</span> : null}
            </a>
          )}
          <a className={`onto-item ${route.view === 'network' ? 'active' : ''}`} href="#/network" onClick={() => setNavOpen(false)}>
            <IconNetwork />
            <span className="truncate">{t('Network')}</span>
          </a>
          <a className={`onto-item ${route.view === 'storage' ? 'active' : ''}`} href="#/storage" onClick={() => setNavOpen(false)}>
            <IconDisk />
            <span className="truncate">{t('Storage')}</span>
          </a>
          <a className={`onto-item ${route.view === 'images' ? 'active' : ''}`} href="#/images" onClick={() => setNavOpen(false)}>
            <IconImage />
            <span className="truncate">{t('Images')}</span>
          </a>
          <a className={`onto-item ${route.view === 'artifacts' ? 'active' : ''}`} href="#/artifacts" onClick={() => setNavOpen(false)}>
            <IconFolder />
            <span className="truncate">{t('Artifacts')}</span>
          </a>
          <a className={`onto-item ${route.view === 'instancetypes' ? 'active' : ''}`} href="#/instancetypes" onClick={() => setNavOpen(false)}>
            <IconLayers />
            <span className="truncate">{t('Sizes & profiles')}</span>
          </a>
          {nodes.error && <div className="side-error">{t('Nodes')}: {(nodes.error as Error).message}</div>}
        </div>
        </>
        )}

        <div className="side-foot">
          <span className="truncate">
            {ctxs.error
              ? t('Backend unreachable')
              : ctx
                ? t('Cluster · {name}', { name: ctxs.data?.contexts.find((c) => c.name === ctx)?.cluster ?? ctx })
                : t('Loading contexts…')}
            {ctxs.data?.auth?.mode === 'token' && ctxs.data.auth.user && (
              <span className="side-user">
                <span className="truncate" title={[ctxs.data.auth.user.username, ...(ctxs.data.auth.user.groups ?? [])].join('\n')}>
                  {ctxs.data.auth.login ?? ctxs.data.auth.user.username}
                </span>
                <button
                  className="linkish"
                  onClick={async () => {
                    await fetch('/api/logout', { method: 'POST' });
                    qc.removeQueries({ predicate: (q) => q.queryKey[0] !== 'contexts' });
                    qc.invalidateQueries({ queryKey: ['contexts'] });
                  }}
                >
                  {t('Sign out')}
                </button>
              </span>
            )}
            <a className="linkish side-about side-help" href="#/help" onClick={() => setNavOpen(false)}>{t('Help')}</a>
            <button className="linkish side-about" onClick={() => setAboutOpen(true)}>
              {t('About')}{about.data && <span className="mono"> · {about.data.version}</span>}
            </button>
          </span>
          <div className="side-switches">
          <ThemeSwitch />
          <div className="lang-switch" role="group" aria-label={t('Language')}>
            {LANGS.map((l) => (
              <button key={l} className={l === lang ? 'active' : ''} aria-pressed={l === lang} onClick={() => setLang(l)}>
                {l.toUpperCase()}
              </button>
            ))}
          </div>
          </div>
        </div>
      </aside>

      {navOpen && <div className="nav-scrim" onClick={() => setNavOpen(false)} />}
      {aboutOpen && <AboutDialog ctx={ctx} onClose={() => setAboutOpen(false)} />}

      <div className="main">
        <div className="mobile-bar">
          <button className="icon-btn" onClick={() => setNavOpen(true)} aria-label={t('Menu')}><IconMenu /></button>
          KorePilot
        </div>

        {err && route.view !== 'vms' && route.view !== 'k8s' && (
          <div className="errbar">
            <span>{err}</span>
            <button className="icon-btn" onClick={() => setErr(undefined)} aria-label={t('Dismiss')}><IconX /></button>
          </div>
        )}
        {route.view === 'help' ? (
          <Suspense fallback={<div className="state"><p>{t('Loading…')}</p></div>}>
            <HelpView topic={route.name} />
          </Suspense>
        ) : route.view === 'k8s' ? (
          !ctx ? <div className="state"><p>{t('Loading…')}</p></div>
            : k8sNet ? <K8sNetwork key={`${ctx}/${scoped ? ns : ''}`} ctx={ctx} vmNs={ns} fixedNs={scoped ? ns : undefined} />
              : <WorkloadsView ctx={ctx} route={route.name} vmNs={ns} fixedNs={scoped ? ns : undefined} />
        ) : route.view === 'snapshots' && ctx ? (
          <SnapshotsView
            ctx={ctx}
            ns={ns}
            version={snapApi.version}
            missing={snapApi.missing}
            snaps={snaps.data?.items}
            snapsError={snaps.error as Error | null}
            restores={restores.data?.items}
            vms={vms.data?.items ?? []}
            vmis={vmis.data?.items ?? []}
            onTake={() => takeSnap?.()}
          />
        ) : route.view === 'backups' && ctx ? (
          <BackupsView key={`${ctx}/${ns}`} ctx={ctx} ns={ns} snapV={snapApi.version} noSnap={snapApi.missing} vms={vms.data?.items ?? []} vmis={vmis.data?.items ?? []} />
        ) : route.view === 'instancetypes' && ctx ? (
          <InstanceTypesView
            ns={ns}
            vms={vms.data?.items ?? []}
            clusterTypes={clusterTypes.data?.items}
            types={nsTypes.data?.items}
            clusterPrefs={clusterPrefs.data?.items}
            prefs={nsPrefs.data?.items}
            error={(clusterTypes.error ?? clusterPrefs.error) as Error | null}
          />
        ) : route.view === 'artifacts' && ctx ? (
          <ArtifactsView ctx={ctx} dir={route.name} />
        ) : route.view === 'images' && ctx ? (
          <ImagesView ctx={ctx} ns={ns} dvs={dvs.data?.items ?? []} vms={vms.data?.items ?? []} />
        ) : route.view === 'storage' && ctx ? (
          <StorageView ctx={ctx} ns={ns} dvs={dvs.data?.items} error={dvs.error as Error | null} vms={vms.data?.items ?? []} />
        ) : route.view === 'network' && ctx ? (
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
            if (!n) return <div className="state"><p>{nodes.data ? t('Node {name} not found.', { name: route.name }) : t('Loading…')}</p><a className="btn" href="#/nodes">{t('Back to nodes')}</a></div>;
            return <NodeDetail ctx={ctx} node={n} vms={vms.data?.items ?? []} vmis={vmis.data?.items ?? []} />;
          })()
        ) : selected && ctx ? (
          (() => {
            const v = vms.data?.items.find((x) => x.metadata.name === selected);
            if (!v) return <div className="state"><p>{vms.data ? t('VirtualMachine {name} not found.', { name: selected }) : t('Loading…')}</p><button className="btn" onClick={() => (location.hash = '')}>{t('Back to the list')}</button></div>;
            return (
              <VmDetail
                ctx={ctx}
                vm={v}
                vmi={vmiBy.get(`${v.metadata.namespace}/${v.metadata.name}`)}
                vms={vms.data?.items ?? []}
                snaps={snaps.data?.items}
                snapVersion={snapApi.version}
                onSnapshot={takeSnap && (() => takeSnap(v))}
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
              <h1>{t('Virtual machines')}</h1>
              <HelpLink topic="vms" />
            </div>
            <div className="toolbar">
              <label className="search small">
                <IconSearch />
                <input placeholder={t('Filter VMs')} value={vmFilter} onChange={(e) => setVmFilter(e.target.value)} />
              </label>
              {(allTags.length > 0 || tagFilter) && (
                <select className="ns-select" aria-label={t('Tag')} value={tagFilter} onChange={(e) => setTagFilter(e.target.value)}>
                  <option value="">{t('All tags')}</option>
                  {tagFilter && !allTags.includes(tagFilter) && <option value={tagFilter}>{tagFilter}</option>}
                  {allTags.map((g) => <option key={g} value={g}>{g}</option>)}
                </select>
              )}
              <button className="btn btn-primary" onClick={() => (location.hash = '#/new')} disabled={!ctx}><IconPlus /> {t('New VM')}</button>
            </div>
          </div>

          {err && (
            <div className="errbar">
              <span>{err}</span>
              <button className="icon-btn" onClick={() => setErr(undefined)} aria-label={t('Dismiss')}><IconX /></button>
            </div>
          )}

          <div className="table-wrap">
            {vms.error ? (
              <div className="state"><p>{t('VMs')}: {(vms.error as Error).message}</p><p>{t('Is KubeVirt installed on this cluster?')}</p></div>
            ) : !vms.data ? (
              <div className="state"><p>{t('Loading…')}</p></div>
            ) : vmShown.length === 0 ? (
              <div className="state">
                <IconServer width={28} height={28} />
                <p>
                  {tagFilter
                    ? t('No VirtualMachines tagged “{tag}”{q}.', { tag: tagFilter, q: vmFilter ? ` · “${vmFilter}”` : '' })
                    : vmFilter ? t('No VirtualMachines matching “{q}”.', { q: vmFilter }) : t('No VirtualMachines.')}
                </p>
              </div>
            ) : (
              <table className="objects">
                <thead>
                  <tr>
                    <th>{t('Name')}</th>
                    <th>{t('Status')}</th>
                    <th className="col-num">CPU</th>
                    <th className="col-num">{t('Memory')}</th>
                    <th className="hide-sm">{t('Node')}</th>
                    <th className="hide-sm">IP</th>
                    <th className="hide-sm">{t('Run strategy')}</th>
                    <th className="col-actions" />
                  </tr>
                </thead>
                <tbody>
                  {vmShown.map((v) => {
                    const vmi = vmiBy.get(`${v.metadata.namespace}/${v.metadata.name}`);
                    const st = v.status?.printableStatus ?? '-';
                    const running = vmi?.status?.phase === 'Running' || st === 'Running';
                    const size = sizing(v, vmi);
                    const pend = pendingRestart(v, vmi);
                    return (
                      <tr key={v.metadata.uid}>
                        <td>
                          <button className="name" onClick={() => (location.hash = `#/vm/${encodeURIComponent(v.metadata.name)}`)}>
                            <IconServer />
                            <span className="truncate">{v.metadata.name}</span>
                          </button>
                          {tagsOf(v).map((g) => (
                            <button
                              key={g.key}
                              className={`chip tag-chip ${tagFilter === tagText(g) ? 'active' : ''}`}
                              title={tagFilter === tagText(g) ? t('Show every VM') : t('Show only VMs tagged {tag}', { tag: tagText(g) })}
                              onClick={() => setTagFilter(tagFilter === tagText(g) ? '' : tagText(g))}
                            >
                              {tagText(g)}
                            </button>
                          ))}
                          {devicesOf(v, vmi).map((x) => (
                            <span key={x.kind + x.resource} className="chip dev-chip" title={`${x.kind === 'gpu' ? 'GPU' : t('Host device')} · ${x.count}× ${x.resource}`}>
                              {x.kind === 'gpu' ? 'GPU ' : ''}{devLabel(x)}
                            </span>
                          ))}
                        </td>
                        <td>
                          <span className={`pill ${tone(st)}`}>{st}</span>
                          {pend && (
                            <span className="pill warn restart-pill" title={[t('Waiting for a restart'), ...pend.items, pend.message].filter(Boolean).join('\n')}>
                              {t('Restart needed')}
                            </span>
                          )}
                        </td>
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
                            onSnapshot={takeSnap && (() => takeSnap(v))}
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
            {t(vmShown.length === 1 ? '{n} VM' : '{n} VMs', { n: vmShown.length })}
            {' · '}
            {t('{n} running', { n: vmShown.filter((v) => v.status?.printableStatus === 'Running').length })}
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
          initialDv={route.name}
          onClose={() => (location.hash = '#/')}
          onCreated={(name) => (location.hash = `#/vm/${encodeURIComponent(name)}`)}
        />
      )}
      {term && ctx && term.kind === 'vnc' && <Vnc ctx={ctx} ns={term.ns} name={term.name} onClose={() => setTerm(undefined)} />}
      {term && ctx && term.kind === 'serial' && <Serial ctx={ctx} ns={term.ns} name={term.name} onClose={() => setTerm(undefined)} />}
      {snapOf && ctx && snapApi.version && (
        <TakeSnapshot
          ctx={ctx}
          ns={ns}
          version={snapApi.version}
          vms={vms.data?.items ?? []}
          vmis={vmis.data?.items ?? []}
          vm={snapOf.vm}
          onClose={() => setSnapOf(undefined)}
        />
      )}
      {yamlOf && ctx && <YamlDrawer ctx={ctx} res={R.vms} o={yamlOf} onClose={() => setYamlOf(undefined)} />}
    </div>
  );
}
