// VM lifecycle actions, Headlamp / virtctl style: start, stop, force stop, restart, force restart,
// soft reboot, pause, unpause, freeze, unfreeze, migrate, delete. Each one is a KubeVirt subresource
// call (or a DELETE), shown only when it makes sense for the VM's current state.
import { CSSProperties, MouseEvent as RMouseEvent, ReactNode, useEffect, useRef, useState } from 'react';
import {
  IconCamera, IconCode, IconMonitor, IconMore, IconMove, IconPause, IconPlay, IconPower, IconRefresh, IconSnow, IconStop, IconTerminal, IconTrash, IconX,
} from './Icons';
import { k8s } from './k8s';
import { VM, VMI } from './vm';
import { t } from './i18n';
import { MigrateDialog } from './Migrate';

export type TermKind = 'vnc' | 'serial';

export type VmState = {
  exists: boolean; // a VMI exists (the VM is starting, running, paused or stopping)
  running: boolean;
  paused: boolean;
  frozen: boolean;
  agent: boolean;
  stopping: boolean;
  migrating: boolean;
  migratable?: { ok: boolean; why?: string };
};

export function vmState(vm: VM, vmi?: VMI): VmState {
  const st = vm.status?.printableStatus ?? '';
  const conds = vmi?.status?.conditions ?? vm.status?.conditions ?? [];
  const c = (t: string) => conds.find((x) => x.type === t);
  const lm = c('LiveMigratable');
  return {
    exists: !!vmi,
    running: vmi?.status?.phase === 'Running',
    paused: c('Paused')?.status === 'True' || st === 'Paused',
    frozen: (vmi?.status as any)?.fsFreezeStatus === 'frozen',
    agent: c('AgentConnected')?.status === 'True',
    stopping: st === 'Stopping' || st === 'Terminating',
    migrating: st === 'Migrating' || (!!vmi?.status?.migrationState?.startTimestamp && !vmi.status.migrationState.endTimestamp),
    migratable: lm && { ok: lm.status === 'True', why: lm.message },
  };
}

type Def = {
  key: string;
  label: string;
  icon: (p: any) => ReactNode;
  on: 'vm' | 'vmi' | 'delete';
  sub?: string; // subresource
  body?: object;
  danger?: boolean;
  confirm?: (name: string) => string; // text of the confirmation dialog
  show: (s: VmState) => boolean;
  disabled?: (s: VmState) => string | undefined; // reason it can't run now
};

export const ACTIONS: Def[] = [
  { key: 'start', label: 'Start', icon: IconPlay, on: 'vm', sub: 'start', show: (s) => !s.exists },
  {
    key: 'stop', label: 'Stop', icon: IconStop, on: 'vm', sub: 'stop', danger: true,
    confirm: (n) => t('Shut down {n}? The guest gets an ACPI power-off and its grace period to stop cleanly. The run strategy becomes Halted, so it stays off.', { n }),
    show: (s) => s.exists && !s.stopping,
  },
  {
    key: 'force-stop', label: 'Force stop', icon: IconPower, on: 'vm', sub: 'stop', body: { gracePeriod: 0 }, danger: true,
    confirm: (n) => t('Force stop {n}? It is powered off immediately, like pulling the plug: unsaved data in the guest is lost.', { n }),
    show: (s) => s.exists,
  },
  {
    key: 'restart', label: 'Restart', icon: IconRefresh, on: 'vm', sub: 'restart', danger: true,
    confirm: (n) => t('Restart {n}? The guest is shut down cleanly and a new instance is started (it may land on another node).', { n }),
    show: (s) => s.exists && !s.stopping,
  },
  {
    key: 'force-restart', label: 'Force restart', icon: IconRefresh, on: 'vm', sub: 'restart', body: { gracePeriod: 0 }, danger: true,
    confirm: (n) => t('Force restart {n}? The instance is killed immediately and a new one started: unsaved data in the guest is lost.', { n }),
    show: (s) => s.exists,
  },
  {
    key: 'softreboot', label: 'Reboot guest', icon: IconRefresh, on: 'vmi', sub: 'softreboot',
    confirm: (n) => t('Reboot the OS inside {n}? Same instance, same node: the guest reboots itself (via the guest agent, or ACPI).', { n }),
    show: (s) => s.running && !s.paused,
  },
  {
    key: 'pause', label: 'Pause', icon: IconPause, on: 'vmi', sub: 'pause',
    confirm: (n) => t('Pause {n}? Its vCPUs are suspended: it keeps its memory but stops running and answering on the network until unpaused.', { n }),
    show: (s) => s.running && !s.paused,
  },
  { key: 'unpause', label: 'Unpause', icon: IconPlay, on: 'vmi', sub: 'unpause', show: (s) => s.paused },
  {
    key: 'freeze', label: 'Freeze filesystems', icon: IconSnow, on: 'vmi', sub: 'freeze', body: { unfreezeTimeout: '5m' },
    confirm: (n) => t('Freeze the filesystems of {n}? Writes inside the guest block until you unfreeze (automatic after 5 minutes). Used for consistent backups / snapshots.', { n }),
    show: (s) => s.running && !s.paused && !s.frozen,
    disabled: (s) => (s.agent ? undefined : t('Needs the QEMU guest agent')),
  },
  { key: 'unfreeze', label: 'Unfreeze filesystems', icon: IconSnow, on: 'vmi', sub: 'unfreeze', show: (s) => s.frozen },
  {
    // Opens MigrateDialog (a target node), not a confirmation.
    key: 'migrate', label: 'Migrate', icon: IconMove, on: 'vm', sub: 'migrate',
    show: (s) => s.running && !s.paused,
    disabled: (s) => (s.migrating ? t('Already migrating') : s.migratable && !s.migratable.ok ? s.migratable.why ?? t('Not live-migratable') : undefined),
  },
  {
    key: 'delete', label: 'Delete VM', icon: IconTrash, on: 'delete', danger: true,
    confirm: (n) => t('Delete {n}? The VM is removed, along with the DataVolumes it created from its templates. This cannot be undone.', { n }),
    show: () => true,
  },
];

export function runAction(ctx: string, vm: VM, a: Def) {
  const ns = vm.metadata.namespace!, name = vm.metadata.name;
  if (a.on === 'delete') return k8s(ctx, `/apis/kubevirt.io/v1/namespaces/${ns}/virtualmachines/${name}`, { method: 'DELETE' });
  const kind = a.on === 'vm' ? 'virtualmachines' : 'virtualmachineinstances';
  return k8s(ctx, `/apis/subresources.kubevirt.io/v1/namespaces/${ns}/${kind}/${name}/${a.sub}`, {
    method: 'PUT',
    body: JSON.stringify(a.body ?? {}),
  });
}

export function Confirm({ def, name, busy, onOk, onCancel }: { def: Def; name: string; busy: boolean; onOk: () => void; onCancel: () => void }) {
  return (
    <div className="modal-backdrop" onClick={onCancel}>
      <div className="dialog" onClick={(e) => e.stopPropagation()}>
        <div className="dialog-head">
          <h2>{t(def.label)}</h2>
          <button className="icon-btn" onClick={onCancel} aria-label={t('Close')}><IconX /></button>
        </div>
        <p className="dialog-body">{def.confirm!(name)}</p>
        <div className="dialog-foot">
          <span className="spacer" />
          <button className="btn" onClick={onCancel}>{t('Cancel')}</button>
          <button className={`btn ${def.danger ? 'btn-danger solid' : 'btn-primary'}`} disabled={busy} onClick={onOk} autoFocus>
            {busy ? t('Working…') : t(def.label)}
          </button>
        </div>
      </div>
    </div>
  );
}

/**
 * Action bar for one VM. `primary` keys are shown as buttons, everything else that applies goes in the "More" menu.
 * compact = icon buttons (list rows); otherwise labelled buttons (detail page).
 */
export function VmActions({ ctx, vm, vmi, onTerm, onYaml, onError, onDeleted, onSnapshot, compact }: {
  ctx: string;
  vm: VM;
  vmi?: VMI;
  onTerm: (k: TermKind) => void;
  onYaml?: () => void;
  onError: (msg?: string) => void;
  onDeleted?: () => void;
  onSnapshot?: () => void; // shown when the snapshot API is there
  compact?: boolean;
}) {
  const s = vmState(vm, vmi);
  const [ask, setAsk] = useState<Def>();
  const [migrate, setMigrate] = useState(false);
  const [busy, setBusy] = useState<string>();
  const [menu, setMenu] = useState(false);
  const [pos, setPos] = useState<CSSProperties>();
  const menuRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!menu) return;
    const close = (e: MouseEvent) => !menuRef.current?.contains(e.target as Node) && setMenu(false);
    const esc = (e: KeyboardEvent) => e.key === 'Escape' && setMenu(false);
    document.addEventListener('mousedown', close);
    document.addEventListener('keydown', esc);
    return () => (document.removeEventListener('mousedown', close), document.removeEventListener('keydown', esc));
  }, [menu]);

  const exec = async (a: Def) => {
    setBusy(a.key);
    try {
      await runAction(ctx, vm, a);
      onError(undefined);
      if (a.on === 'delete') onDeleted?.();
    } catch (e: any) {
      onError(`${t(a.label)} ${vm.metadata.name}: ${e.message}`);
    } finally {
      setBusy(undefined);
      setAsk(undefined);
    }
  };
  // The menu is position:fixed so scrolling tables don't clip it; opens upward near the bottom of the window.
  const toggleMenu = (e: RMouseEvent<HTMLButtonElement>) => {
    const r = e.currentTarget.getBoundingClientRect();
    const right = Math.max(8, innerWidth - r.right);
    setPos(r.bottom > innerHeight - 320 ? { right, bottom: innerHeight - r.top + 4 } : { right, top: r.bottom + 4 });
    setMenu(!menu);
  };
  const trigger = (a: Def) => {
    setMenu(false);
    a.key === 'migrate' ? setMigrate(true) : a.confirm ? setAsk(a) : exec(a);
  };

  const avail = ACTIONS.filter((a) => a.show(s));
  const primaryKeys = compact ? ['start', 'unpause'] : ['start', 'unpause', 'stop', 'restart'];
  const primary = avail.filter((a) => primaryKeys.includes(a.key));
  const rest = avail.filter((a) => !primaryKeys.includes(a.key));

  const btn = (a: Def) => {
    const why = a.disabled?.(s);
    return compact ? (
      <button key={a.key} className={`icon-btn ${a.danger ? 'danger' : ''}`} title={why ?? t(a.label)} disabled={!!why || !!busy} onClick={() => trigger(a)}>
        <a.icon />
      </button>
    ) : (
      <button key={a.key} className={`btn btn-sm ${a.danger ? 'btn-danger' : ''}`} title={why} disabled={!!why || !!busy} onClick={() => trigger(a)}>
        <a.icon /> {busy === a.key ? '…' : t(a.label)}
      </button>
    );
  };

  return (
    <>
      {primary.map(btn)}
      {s.running && (
        <button className="btn btn-sm" title={t('Serial console')} onClick={() => onTerm('serial')}><IconTerminal /> {t('Console')}</button>
      )}
      {s.running && (
        <button className="btn btn-sm" title={t('Graphical console (VNC)')} onClick={() => onTerm('vnc')}><IconMonitor /> VNC</button>
      )}
      {onYaml && !compact && <button className="btn btn-sm" onClick={onYaml}><IconCode /> YAML</button>}
      <div className="menu-wrap" ref={menuRef}>
        {compact ? (
          <button className="icon-btn" title={t('More actions')} aria-haspopup="menu" aria-expanded={menu} onClick={toggleMenu}><IconMore /></button>
        ) : (
          <button className="btn btn-sm" aria-haspopup="menu" aria-expanded={menu} onClick={toggleMenu}><IconMore /> {t('More')}</button>
        )}
        {menu && (
          <div className="menu" role="menu" style={pos}>
            {onSnapshot && (
              <>
                <button role="menuitem" className="menu-item" disabled={!!busy} onClick={() => (setMenu(false), onSnapshot())}>
                  <IconCamera /><span>{t('Take snapshot')}</span>
                </button>
                <div className="menu-sep" />
              </>
            )}
            {rest.map((a, i) => {
              const why = a.disabled?.(s);
              const sep = a.key === 'delete' && i > 0;
              return (
                <div key={a.key}>
                  {sep && <div className="menu-sep" />}
                  <button role="menuitem" className={`menu-item ${a.danger ? 'danger' : ''}`} disabled={!!why || !!busy} title={why} onClick={() => trigger(a)}>
                    <a.icon />
                    <span>{t(a.label)}{why && <small>{why}</small>}</span>
                  </button>
                </div>
              );
            })}
            {compact && onYaml && (
              <>
                <div className="menu-sep" />
                <button role="menuitem" className="menu-item" onClick={() => (setMenu(false), onYaml())}><IconCode /><span>{t('View YAML')}</span></button>
              </>
            )}
          </div>
        )}
      </div>
      {migrate && <MigrateDialog ctx={ctx} vm={vm} vmi={vmi} onClose={() => setMigrate(false)} onError={onError} />}
      {ask && <Confirm def={ask} name={vm.metadata.name} busy={!!busy} onOk={() => exec(ask)} onCancel={() => setAsk(undefined)} />}
    </>
  );
}
