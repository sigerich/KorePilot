// Live migration: the Migrate dialog (pick a node or let the scheduler choose), and the VM page's banner that
// follows the migration and can cancel it.
// The dialog calls the VM's migrate subresource, whose MigrateOptions take an addedNodeSelector (KubeVirt 1.3+):
// a target node is kubernetes.io/hostname=<node>. It can only narrow what the VM's own selectors allow.
// KubeVirt makes a VirtualMachineInstanceMigration (VMIM) for it, labelled kubevirt.io/vmi-name. The banner
// watches the VM's VMIMs: its phase, the target pod (labelled kubevirt.io/migrationJobUID=<VMIM uid>) while it
// waits to be scheduled, and the result. Cancel deletes the VMIM: KubeVirt aborts the migration and the VM stays
// where it was. Without the right to list VMIMs, the VMI's own status.migrationState still gives the essentials.
import { useQuery } from '@tanstack/react-query';
import { useEffect, useMemo, useState } from 'react';
import { IconX } from './Icons';
import { k8s, KObj, Res, useCan, useWatchList } from './k8s';
import { t } from './i18n';
import { HelpLink } from './ui';
import { age, Condition, VM, VMI } from './vm';

export const VMIMS: Res = { group: 'kubevirt.io', version: 'v1', plural: 'virtualmachineinstancemigrations', namespaced: true };

export type MigState = NonNullable<NonNullable<VMI['status']>['migrationState']>;
export type Migration = KObj<
  { vmiName?: string; addedNodeSelector?: Record<string, string> },
  { phase?: string; phaseTransitionTimestamps?: { phase: string; phaseTransitionTimestamp: string }[]; migrationState?: MigState; conditions?: Condition[] }
>;

type Taint = { key: string; value?: string; effect: string };
type Toleration = { key?: string; operator?: string; value?: string; effect?: string };
type Node = KObj<{ unschedulable?: boolean; taints?: Taint[] }, { conditions?: Condition[] }>;

const DONE = new Set(['Succeeded', 'Failed']);
// KubeVirt's phases, in order (VirtualMachineInstanceMigrationPhase).
const STEPS: [string, string][] = [
  ['Pending', 'Queued'],
  ['Scheduling', 'Placing the target'],
  ['Scheduled', 'Target placed'],
  ['PreparingTarget', 'Preparing the target'],
  ['TargetReady', 'Target ready'],
  ['Running', 'Copying'],
  ['Succeeded', 'Done'],
];

const tolerated = (taint: Taint, tols: Toleration[]) =>
  tols.some((o) =>
    (!o.effect || o.effect === taint.effect) &&
    (o.operator === 'Exists' ? !o.key || o.key === taint.key : o.key === taint.key && (o.value ?? '') === (taint.value ?? '')));

/** The nodes, with why each one can't take the VM (undefined: it can, as far as the dialog can tell). */
function useTargets(ctx: string, vm: VM, vmi?: VMI) {
  const nodes = useQuery({
    queryKey: ['node-list', ctx],
    retry: false,
    queryFn: () => k8s<{ items: Node[] }>(ctx, '/api/v1/nodes').then((l) => l.items ?? []),
  });
  const tpl = vm.spec?.template?.spec ?? {};
  const here = vmi?.status?.nodeName;
  const list = useMemo(() => (nodes.data ?? []).map((n) => {
    const labels = n.metadata.labels ?? {};
    const ready = n.status?.conditions?.find((c) => c.type === 'Ready')?.status === 'True';
    const sel = Object.entries((tpl.nodeSelector ?? {}) as Record<string, string>).find(([k, v]) => labels[k] !== v);
    const taint = (n.spec?.taints ?? []).find((x) => x.effect !== 'PreferNoSchedule' && x.key !== 'node.kubernetes.io/unschedulable' && !tolerated(x, tpl.tolerations ?? []));
    const why = n.metadata.name === here ? t('Current node')
      : n.spec?.unschedulable ? t('Cordoned')
      : !ready ? t('Not ready')
      : labels['kubevirt.io/schedulable'] !== 'true' ? t('KubeVirt doesn’t run VMs there')
      : sel ? t('Doesn’t match the VM’s node selector ({k})', { k: sel[0] })
      : taint ? t('Taint {k}', { k: `${taint.key}${taint.value ? `=${taint.value}` : ''}:${taint.effect}` })
      : undefined;
    return { name: n.metadata.name, host: labels['kubernetes.io/hostname'] ?? n.metadata.name, why };
  }), [nodes.data, here, tpl.nodeSelector, tpl.tolerations]);
  return { list, known: nodes.isSuccess, loading: nodes.isLoading };
}

/** The VM's migrations, oldest first; [] when the user may not list them. */
export function useMigrations(ctx: string, ns: string, vmiName: string) {
  const q = useWatchList<Migration>(ctx, VMIMS, ns);
  return useMemo(
    () => (q.data?.items ?? [])
      .filter((m) => m.spec?.vmiName === vmiName)
      .sort((a, b) => (a.metadata.creationTimestamp ?? '').localeCompare(b.metadata.creationTimestamp ?? '')),
    [q.data, vmiName],
  );
}

const when = (m: Migration, phase: string) => m.status?.phaseTransitionTimestamps?.find((p) => p.phase === phase)?.phaseTransitionTimestamp;
const secs = (from?: string, to?: string) => (from ? Math.max(0, Math.round(((to ? Date.parse(to) : Date.now()) - Date.parse(from)) / 1000)) : undefined);
export function fmtDur(s?: number) {
  if (s === undefined) return '';
  return s < 60 ? `${s} s` : s < 3600 ? `${Math.floor(s / 60)} min ${String(s % 60).padStart(2, '0')} s` : `${Math.floor(s / 3600)} h ${Math.floor((s % 3600) / 60)} min`;
}

/** Is a migration of this VM under way? From its VMIMs, else from the VMI's migrationState. */
export function activeMigration(migs: Migration[], vmi?: VMI) {
  const m = [...migs].reverse().find((x) => !DONE.has(x.status?.phase ?? ''));
  if (m) return m;
  const ms = vmi?.status?.migrationState;
  return ms && ms.startTimestamp && !ms.completed && !ms.failed && !ms.endTimestamp ? ms : undefined;
}

export function MigrateDialog({ ctx, vm, vmi, onClose, onError }: {
  ctx: string;
  vm: VM;
  vmi?: VMI;
  onClose: () => void;
  onError: (msg?: string) => void;
}) {
  const ns = vm.metadata.namespace!, name = vm.metadata.name;
  const here = vmi?.status?.nodeName;
  const lm = vmi?.status?.conditions?.find((c) => c.type === 'LiveMigratable');
  const { list, known, loading } = useTargets(ctx, vm, vmi);
  const migs = useMigrations(ctx, ns, name);
  const busyMig = activeMigration(migs, vmi);
  const ok = list.filter((n) => !n.why);
  const [target, setTarget] = useState(''); // '' = any node
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string>();

  const problem = lm?.status !== 'True' ? (lm?.message || t('Not live-migratable'))
    : busyMig ? t('A migration of {n} is already under way.', { n: name })
    : known && list.length === 1 ? t('This cluster has a single node: a live migration needs a second one.')
    : known && !ok.length ? t('No other node can take it now.')
    : undefined;

  const go = async () => {
    setBusy(true);
    setErr(undefined);
    try {
      const host = list.find((n) => n.name === target)?.host;
      await k8s(ctx, `/apis/subresources.kubevirt.io/v1/namespaces/${ns}/virtualmachines/${encodeURIComponent(name)}/migrate`, {
        method: 'PUT',
        body: JSON.stringify(host ? { addedNodeSelector: { 'kubernetes.io/hostname': host } } : {}),
      });
      onError(undefined);
      onClose();
    } catch (e: any) {
      setErr(e.message);
      setBusy(false);
    }
  };

  const block = vmi?.status?.migrationMethod === 'BlockMigration';
  return (
    <div className="modal-backdrop" onClick={onClose}>
      <div className="dialog wide-dialog" onClick={(e) => e.stopPropagation()}>
        <div className="dialog-head">
          <h2>{t('Migrate {n}', { n: name })}</h2>
          <HelpLink topic="migrate" newTab />
          <button className="icon-btn" onClick={onClose} aria-label={t('Close')}><IconX /></button>
        </div>
        <div className="dialog-body">
          <p>
            {t('The VM keeps running while KubeVirt copies it to another node; it pauses for a moment at the end to switch over.')}
            {here && <> {t('Now on {node}.', { node: here })}</>}
          </p>
          {block && <p className="muted sub">{t('Some of its disks are local to the node: they are copied too (block migration), which takes longer.')}</p>}
          <div className="nic-how mig-targets">
            <label className="check">
              <input type="radio" name="target" checked={target === ''} onChange={() => setTarget('')} disabled={!!problem} />
              <span>{t('Any node')}<small>{t('The scheduler picks one')}</small></span>
            </label>
            {list.filter((n) => n.name !== here || list.length > 1).map((n) => (
              <label key={n.name} className={`check ${n.why ? 'disabled' : ''}`} title={n.why}>
                <input type="radio" name="target" checked={target === n.name} disabled={!!n.why || !!problem} onChange={() => setTarget(n.name)} />
                <span className="mono">{n.name}{n.why && <small>{n.why}</small>}</span>
              </label>
            ))}
            {loading && <p className="muted sub">{t('Loading…')}</p>}
            {!loading && !known && <p className="muted sub">{t('You can’t list the nodes: the scheduler picks one.')}</p>}
          </div>
          {problem && <p className="callout warn">{problem}</p>}
          {err && <p className="err">{err}</p>}
        </div>
        <div className="dialog-foot">
          <span className="spacer" />
          <button className="btn" onClick={onClose}>{t('Cancel')}</button>
          <button className="btn btn-primary" disabled={busy || !!problem} onClick={go} autoFocus>
            {busy ? t('Working…') : t('Migrate')}
          </button>
        </div>
      </div>
    </div>
  );
}

/** Ticks every second while `on`, for elapsed times. */
function useTick(on: boolean) {
  const [, set] = useState(0);
  useEffect(() => {
    if (!on) return;
    const id = setInterval(() => set((n) => n + 1), 1000);
    return () => clearInterval(id);
  }, [on]);
}

/** The VM page's banner: a migration under way (steps, nodes, why the target waits, Cancel), then its result. */
export function MigrationBanner({ ctx, vm, vmi, onError }: { ctx: string; vm: VM; vmi?: VMI; onError: (msg?: string) => void }) {
  const ns = vm.metadata.namespace!, name = vm.metadata.name;
  const migs = useMigrations(ctx, ns, name);
  const act = activeMigration(migs, vmi);
  const mig = act && 'metadata' in act ? act : undefined; // the VMIM, when the user may see it
  const last = migs[migs.length - 1];
  const vms = vmi?.status?.migrationState;
  const [dismissed, setDismissed] = useState<string>();
  const [cancelling, setCancelling] = useState<string>();
  const [cancelled, setCancelled] = useState<{ uid: string; at: string }>();
  const canCancel = useCan(ctx, ns, 'delete', VMIMS, mig?.metadata.name ?? '', undefined, !!mig);
  useTick(!!act);

  const phase = mig?.status?.phase;
  const uid = mig?.metadata.uid;
  // The VMIM's own migrationState, else the VMI's when it is about this migration.
  const ms: MigState | undefined = mig
    ? { ...(vms?.migrationUid === uid ? vms : {}), ...(mig.status?.migrationState ?? {}) }
    : act && !mig ? (act as MigState) : undefined;
  const waiting = !!mig && (phase === 'Pending' || phase === 'Scheduling');
  const pod = useQuery({
    queryKey: ['mig-pod', ctx, ns, uid],
    enabled: waiting && !!uid,
    refetchInterval: 3000,
    retry: false,
    queryFn: () => k8s<{ items: KObj<any, { phase?: string; conditions?: Condition[] }>[] }>(ctx,
      `/api/v1/namespaces/${ns}/pods?labelSelector=${encodeURIComponent(`kubevirt.io/migrationJobUID=${uid}`)}`).then((l) => l.items[0]),
  });
  const unsched = waiting ? pod.data?.status?.conditions?.find((c) => c.type === 'PodScheduled' && c.status === 'False') : undefined;
  // Why the target waited, kept for the result: KubeVirt deletes the pod when it gives up.
  const [seen, setSeen] = useState<{ uid: string; msg: string }>();
  useEffect(() => { if (uid && unsched?.message) setSeen({ uid, msg: unsched.message }); }, [uid, unsched?.message]);
  // A failed VMIM often carries no reason in its status (a target that was never scheduled): its events say why.
  const failed = last?.status?.phase === 'Failed' && !last.status?.migrationState?.failureReason ? last : undefined;
  const events = useQuery({
    queryKey: ['mig-events', ctx, ns, failed?.metadata.uid],
    enabled: !!failed,
    retry: false,
    queryFn: () => k8s<{ items: { reason?: string; message?: string; type?: string }[] }>(ctx, `/api/v1/namespaces/${ns}/events?fieldSelector=${
      encodeURIComponent(`involvedObject.kind=VirtualMachineInstanceMigration,involvedObject.name=${failed!.metadata.name}`)}`).then((l) => l.items ?? []),
  });
  const evReason = (() => {
    const ev = events.data ?? [];
    if (ev.some((e) => /unschedulable.*timeout/i.test(e.message ?? ''))) return t('Its target pod could not be scheduled in time.');
    return [...ev].reverse().find((e) => e.reason === 'FailedMigration')?.message;
  })();

  const cancel = async () => {
    if (!mig) return;
    setCancelling(mig.metadata.uid);
    try {
      await k8s(ctx, `/apis/kubevirt.io/v1/namespaces/${ns}/virtualmachineinstancemigrations/${mig.metadata.name}`, { method: 'DELETE' });
      setCancelled({ uid: mig.metadata.uid!, at: new Date().toISOString() });
      onError(undefined);
    } catch (e: any) {
      setCancelling(undefined);
      onError(`${t('Cancel the migration')}: ${e.message}`);
    }
  };

  if (act) {
    const from = ms?.sourceNode ?? vmi?.status?.nodeName;
    const to = ms?.targetNode ?? Object.values(mig?.spec?.addedNodeSelector ?? {})[0];
    const start = mig?.metadata.creationTimestamp ?? ms?.startTimestamp;
    const stepIdx = STEPS.findIndex(([p]) => p === phase);
    const stopping = !!mig?.metadata.deletionTimestamp || cancelling === uid || ms?.abortRequested;
    return (
      <div className="callout warn mig-banner">
        <div className="mig-head">
          <b>{stopping ? t('Cancelling the migration…') : t('Migrating')}</b>
          <span className="mono">{from ?? '?'} → {to ?? t('a node the scheduler picks')}</span>
          <span className="muted">{fmtDur(secs(start))}</span>
          <span className="spacer" />
          {mig && canCancel !== false && (
            <button className="btn btn-sm" disabled={stopping} onClick={cancel} title={t('KubeVirt aborts it; the VM stays on {n}', { n: from ?? '' })}>
              {stopping ? t('Working…') : t('Cancel')}
            </button>
          )}
        </div>
        {mig && (
          <ol className="mig-steps">
            {STEPS.slice(0, -1).map(([p, label], i) => (
              <li key={p} className={i < stepIdx ? 'done' : i === stepIdx ? 'now' : ''}>{t(label)}</li>
            ))}
          </ol>
        )}
        {mig && stepIdx < 0 && phase && <p className="muted sub">{t('Phase')}: {phase}</p>}
        {waiting && (
          <p className="sub">
            {unsched ? <>{t('The target pod can’t be scheduled:')} <span className="muted">{unsched.message}</span></>
              : phase === 'Pending' && (secs(start) ?? 0) > 5 ? t('Waiting its turn: KubeVirt limits how many migrations run at once.')
              : t('Waiting for the target pod to be scheduled.')}
            {unsched && <> {t('KubeVirt gives up if it stays so (after 5 minutes by default).')}</>}
          </p>
        )}
        {phase === 'Running' && <p className="sub muted">{t('Memory is copied while the guest runs; pages it keeps writing are copied again.')}</p>}
      </div>
    );
  }

  // The last migration's outcome, for a while after it ended: its VMIM, or the VMI's migrationState when that is
  // newer (a cancelled VMIM is deleted), or the cancel just done here (a target never started leaves no end time).
  const lastEnd = last ? (when(last, 'Succeeded') ?? when(last, 'Failed')) : undefined;
  const fromVmi = !!vms?.endTimestamp && (!last || (vms.migrationUid !== last.metadata.uid && (!lastEnd || vms.endTimestamp > lastEnd)));
  let res: { uid?: string; ms?: MigState; ended?: string; start?: string; ok: boolean; aborted: boolean; reason?: string } | undefined;
  if (fromVmi) {
    res = { uid: vms!.migrationUid, ms: vms, ended: vms!.endTimestamp, start: vms!.startTimestamp, ok: !!vms!.completed && !vms!.failed, aborted: !!vms!.abortRequested || vms!.abortStatus === 'Succeeded' };
  } else if (last && lastEnd) {
    const lms: MigState = { ...(vms?.migrationUid === last.metadata.uid ? vms : {}), ...(last.status?.migrationState ?? {}) };
    res = {
      uid: last.metadata.uid, ms: lms, ended: lastEnd, start: last.metadata.creationTimestamp, ok: last.status?.phase === 'Succeeded',
      aborted: !!lms.abortRequested || lms.abortStatus === 'Succeeded',
      reason: [lms.failureReason || last.status?.conditions?.find((c) => c.message)?.message || evReason,
        seen && seen.uid === last.metadata.uid ? seen.msg : undefined].filter(Boolean).join(' '),
    };
  }
  if (cancelled && (!res || res.uid === cancelled.uid || (res.ended ?? '') < cancelled.at)) {
    res = { uid: cancelled.uid, ended: cancelled.at, ok: false, aborted: true, ms: res?.uid === cancelled.uid ? res.ms : undefined };
  }
  if (!res?.uid || !res.ended || dismissed === res.uid || Date.now() - Date.parse(res.ended) > 15 * 60_000) return null;
  const { ok: okd, aborted, reason } = res;
  const lastUid = res.uid;
  const ended = res.ended;
  const from = res.ms?.sourceNode, to = res.ms?.targetNode;
  const dur = fmtDur(secs(res.start, ended));
  return (
    <div className={`callout mig-banner ${okd ? 'ok' : aborted ? '' : 'warn'}`}>
      <div className="mig-head">
        <span className={`pill ${okd ? 'live' : aborted ? 'idle' : 'down'}`}>{okd ? t('Migrated') : aborted ? t('Cancelled') : t('Migration failed')}</span>
        <span>
          {okd ? t('From {a} to {b} in {d}.', { a: from ?? '?', b: to ?? vmi?.status?.nodeName ?? '?', d: dur })
            : t('{vm} keeps running on {n}.', { vm: name, n: vmi?.status?.nodeName ?? from ?? '?' })}
          {!okd && !aborted && reason && <span className="muted"> {reason}</span>}
          <span className="muted" title={ended}> · {t('{age} ago', { age: age(ended) })}</span>
        </span>
        <span className="spacer" />
        <button className="icon-btn" onClick={() => setDismissed(lastUid)} aria-label={t('Close')}><IconX /></button>
      </div>
    </div>
  );
}

