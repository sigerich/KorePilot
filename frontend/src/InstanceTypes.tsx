// Instance types page: KubeVirt instancetypes (sizes: vCPU, memory, dedicated CPUs, huge pages, GPUs…)
// and preferences (guest-OS defaults: disk bus, NIC model, firmware, TPM…), the cluster-wide ones
// that virt-operator deploys with commonInstancetypesDeployment and the namespaced ones of the VM
// namespace. Read-only; "Used by" lists the VMs whose spec.instancetype / spec.preference points at one.
import { Fragment, useMemo, useState } from 'react';
import { stringify } from 'yaml';
import { IconLayers, IconSearch } from './Icons';
import { KObj } from './k8s';
import { t } from './i18n';
import { VM } from './vm';
import { HelpLink } from './ui';

export type InstanceType = KObj<{
  cpu?: { guest?: number; dedicatedCPUPlacement?: boolean; isolateEmulatorThread?: boolean; numa?: object; realtime?: object };
  memory?: { guest?: string; hugepages?: { pageSize?: string }; overcommitPercent?: number };
  gpus?: { name: string; deviceName: string }[];
  hostDevices?: { name: string; deviceName: string }[];
}>;
export type Preference = KObj<Record<string, any>>;

const CLUSTER_IT = 'VirtualMachineClusterInstancetype';
const CLUSTER_PREF = 'VirtualMachineClusterPreference';
const L = 'instancetype.kubevirt.io/';

type Kind = 'types' | 'prefs';

/** Cluster-wide first, then the namespace's own; each tagged with its scope. */
const merge = <T extends KObj>(cluster: T[] | undefined, own: T[] | undefined) => [
  ...(cluster ?? []).map((o) => ({ o, cluster: true })),
  ...(own ?? []).map((o) => ({ o, cluster: false })),
];

/** VMs referencing this object: spec.instancetype / spec.preference with a matching kind (cluster kind is the default). */
function users(vms: VM[], field: 'instancetype' | 'preference', name: string, cluster: boolean) {
  const clusterKind = field === 'instancetype' ? CLUSTER_IT : CLUSTER_PREF;
  return vms.filter((v) => {
    const ref = v.spec?.[field];
    if (ref?.name !== name) return false;
    const isCluster = !ref.kind || ref.kind.toLowerCase() === clusterKind.toLowerCase();
    return isCluster === cluster;
  });
}

const VmLinks = ({ list }: { list: VM[] }) =>
  list.length ? (
    <>{list.map((v) => <a key={v.metadata.name} className="link" href={`#/vm/${encodeURIComponent(v.metadata.name)}`}>{v.metadata.name} </a>)}</>
  ) : (
    <span className="muted">—</span>
  );

/** The flags that matter when picking a size: what the node must provide. */
function extras(it: InstanceType) {
  const s = it.spec ?? {};
  const out: string[] = [];
  if (s.cpu?.dedicatedCPUPlacement) out.push(t('dedicated CPUs'));
  if (s.cpu?.isolateEmulatorThread) out.push(t('isolated emulator'));
  if (s.cpu?.numa) out.push('NUMA');
  if (s.cpu?.realtime) out.push('realtime');
  if (s.memory?.hugepages?.pageSize) out.push(t('hugepages {size}', { size: s.memory.hugepages.pageSize }));
  if (s.memory?.overcommitPercent) out.push(t('overcommit {n}%', { n: s.memory.overcommitPercent }));
  for (const g of s.gpus ?? []) out.push(`GPU ${g.deviceName}`);
  for (const h of s.hostDevices ?? []) out.push(h.deviceName);
  return out;
}

/** Readable summary of a preference's main choices. */
function prefSummary(p: Preference) {
  const s = p.spec ?? {};
  const fw = s.firmware ?? {};
  const efi = fw.preferredEfi ?? (fw.preferredUseEfi ? {} : undefined);
  return {
    display: p.metadata.annotations?.['openshift.io/display-name'],
    os: p.metadata.labels?.[`${L}os-type`],
    disk: s.devices?.preferredDiskBus as string | undefined,
    nic: s.devices?.preferredInterfaceModel as string | undefined,
    firmware: efi ? (efi.secureBoot || fw.preferredUseSecureBoot ? 'EFI + Secure Boot' : 'EFI') : fw.preferredUseBios ? 'BIOS' : undefined,
    tpm: s.devices?.preferredTPM ? (s.devices.preferredTPM.persistent ? t('persistent') : t('yes')) : undefined,
    min: [s.requirements?.cpu?.guest && `${s.requirements.cpu.guest} vCPU`, s.requirements?.memory?.guest].filter(Boolean).join(' · '),
  };
}

/** Raw spec plus description, shown when a row is expanded. */
function Details({ o, colSpan }: { o: KObj; colSpan: number }) {
  const desc = o.metadata.annotations?.[`${L}description`];
  return (
    <tr className="it-detail">
      <td colSpan={colSpan}>
        {desc && <p className="muted wrap it-desc">{desc}</p>}
        <pre className="it-yaml">{stringify(o.spec ?? {})}</pre>
      </td>
    </tr>
  );
}

export function InstanceTypesView({
  ns,
  vms,
  clusterTypes,
  types,
  clusterPrefs,
  prefs,
  error,
}: {
  ns: string;
  vms: VM[];
  clusterTypes?: InstanceType[];
  types?: InstanceType[];
  clusterPrefs?: Preference[];
  prefs?: Preference[];
  error?: Error | null;
}) {
  const [kind, setKind] = useState<Kind>(() => (location.hash.endsWith('/preferences') ? 'prefs' : 'types'));
  const [filter, setFilter] = useState('');
  const [series, setSeries] = useState('');
  const [open, setOpen] = useState<string>();
  const q = filter.toLowerCase();

  const allTypes = useMemo(() => merge(clusterTypes, types), [clusterTypes, types]);
  const allPrefs = useMemo(() => merge(clusterPrefs, prefs), [clusterPrefs, prefs]);
  const seriesList = useMemo(
    () => [...new Set(allTypes.map(({ o }) => o.metadata.annotations?.[`${L}displayName`]).filter(Boolean) as string[])].sort(),
    [allTypes],
  );

  const shownTypes = allTypes
    .filter(({ o }) => !series || o.metadata.annotations?.[`${L}displayName`] === series)
    .filter(({ o }) => o.metadata.name.toLowerCase().includes(q))
    // by series, then by size within it
    .sort((a, b) => {
      const sa = a.o.metadata.name.split('.')[0], sb = b.o.metadata.name.split('.')[0];
      if (sa !== sb) return sa.localeCompare(sb);
      return (a.o.spec?.cpu?.guest ?? 0) - (b.o.spec?.cpu?.guest ?? 0) || a.o.metadata.name.localeCompare(b.o.metadata.name);
    });
  const shownPrefs = allPrefs.filter(({ o }) => {
    const d = o.metadata.annotations?.['openshift.io/display-name'] ?? '';
    return o.metadata.name.toLowerCase().includes(q) || d.toLowerCase().includes(q);
  });

  const loading = kind === 'types' ? !clusterTypes : !clusterPrefs;
  const count = kind === 'types' ? shownTypes.length : shownPrefs.length;
  const toggle = (key: string) => setOpen((o) => (o === key ? undefined : key));
  const pick = (k: Kind) => {
    setKind(k);
    setOpen(undefined);
    history.replaceState(null, '', k === 'prefs' ? '#/instancetypes/preferences' : '#/instancetypes');
  };

  return (
    <div className="browser">
      <div className="browser-head">
        <div className="page-title"><h1>{t('Sizes & profiles')}</h1><HelpLink topic="sizes" /></div>
        <div className="toolbar">
          <div className="seg" role="group">
            <button className={kind === 'types' ? 'active' : ''} onClick={() => pick('types')}>
              {t('Sizes')} {clusterTypes && <span className="muted">{allTypes.length}</span>}
            </button>
            <button className={kind === 'prefs' ? 'active' : ''} onClick={() => pick('prefs')}>
              {t('Preferences')} {clusterPrefs && <span className="muted">{allPrefs.length}</span>}
            </button>
          </div>
          {kind === 'types' && seriesList.length > 0 && (
            <select className="it-series" value={series} onChange={(e) => setSeries(e.target.value)} aria-label={t('Series')}>
              <option value="">{t('All series')}</option>
              {seriesList.map((s) => <option key={s} value={s}>{s}</option>)}
            </select>
          )}
          <label className="search small">
            <IconSearch />
            <input placeholder={kind === 'types' ? t('Filter sizes') : t('Filter preferences')} value={filter} onChange={(e) => setFilter(e.target.value)} />
          </label>
        </div>
      </div>

      <div className="table-wrap">
        {error ? (
          <div className="state">
            <p>{t('Sizes & profiles')}: {error.message}</p>
            <p>{t('Is KubeVirt installed, with commonInstancetypesDeployment enabled?')}</p>
          </div>
        ) : loading ? (
          <div className="state"><p>{t('Loading…')}</p></div>
        ) : count === 0 ? (
          <div className="state">
            <IconLayers width={28} height={28} />
            <p>{filter || series ? t('Nothing matches.') : t('None on this cluster: enable commonInstancetypesDeployment in the KubeVirt CR.')}</p>
          </div>
        ) : kind === 'types' ? (
          <table className="objects">
            <thead>
              <tr>
                <th>{t('Name')}</th>
                <th className="hide-sm">{t('Series')}</th>
                <th className="col-num">vCPU</th>
                <th className="col-num">{t('Memory')}</th>
                <th>{t('Requires')}</th>
                <th className="hide-sm">{t('Scope')}</th>
                <th>{t('Used by')}</th>
              </tr>
            </thead>
            <tbody>
              {shownTypes.map(({ o, cluster }) => {
                const key = `${cluster ? 'c' : 'n'}/${o.metadata.name}`;
                const x = extras(o);
                return (
                  <Fragment key={key}>
                    <tr className="clickable" onClick={() => toggle(key)} aria-expanded={open === key}>
                      <td><span className="name"><IconLayers /><span className="truncate mono">{o.metadata.name}</span></span></td>
                      <td className="hide-sm muted">{o.metadata.annotations?.[`${L}displayName`] ?? '—'}</td>
                      <td className="col-num">{o.spec?.cpu?.guest ?? '—'}</td>
                      <td className="col-num">{o.spec?.memory?.guest ?? '—'}</td>
                      <td>{x.length ? <span className="chips">{x.map((e) => <span key={e} className="chip">{e}</span>)}</span> : <span className="muted">—</span>}</td>
                      <td className="hide-sm muted">{cluster ? t('cluster') : ns}</td>
                      <td onClick={(e) => e.stopPropagation()}><VmLinks list={users(vms, 'instancetype', o.metadata.name, cluster)} /></td>
                    </tr>
                    {open === key && <Details o={o} colSpan={7} />}
                  </Fragment>
                );
              })}
            </tbody>
          </table>
        ) : (
          <table className="objects">
            <thead>
              <tr>
                <th>{t('Name')}</th>
                <th className="hide-sm">{t('Operating system')}</th>
                <th>{t('Disk bus')}</th>
                <th>{t('NIC model')}</th>
                <th className="hide-sm">{t('Firmware')}</th>
                <th className="hide-sm">TPM</th>
                <th className="hide-sm">{t('Minimum')}</th>
                <th className="hide-sm">{t('Scope')}</th>
                <th>{t('Used by')}</th>
              </tr>
            </thead>
            <tbody>
              {shownPrefs.map(({ o, cluster }) => {
                const key = `${cluster ? 'c' : 'n'}/${o.metadata.name}`;
                const s = prefSummary(o);
                return (
                  <Fragment key={key}>
                    <tr className="clickable" onClick={() => toggle(key)} aria-expanded={open === key}>
                      <td><span className="name"><IconLayers /><span className="truncate mono">{o.metadata.name}</span></span></td>
                      <td className="hide-sm">{s.display ?? <span className="muted">{s.os ?? '—'}</span>}</td>
                      <td>{s.disk ?? <span className="muted">—</span>}</td>
                      <td>{s.nic ?? <span className="muted">—</span>}</td>
                      <td className="hide-sm">{s.firmware ?? <span className="muted">—</span>}</td>
                      <td className="hide-sm">{s.tpm ?? <span className="muted">—</span>}</td>
                      <td className="hide-sm muted">{s.min || '—'}</td>
                      <td className="hide-sm muted">{cluster ? t('cluster') : ns}</td>
                      <td onClick={(e) => e.stopPropagation()}><VmLinks list={users(vms, 'preference', o.metadata.name, cluster)} /></td>
                    </tr>
                    {open === key && <Details o={o} colSpan={9} />}
                  </Fragment>
                );
              })}
            </tbody>
          </table>
        )}
      </div>
      <div className="browser-foot">
        {!loading && !error && <>{t('{n} shown', { n: count })} · {t('Click a row for its full definition.')}</>}
      </div>
    </div>
  );
}
