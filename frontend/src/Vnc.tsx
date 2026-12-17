import RFB from '@novnc/novnc';
import { useEffect, useRef, useState } from 'react';
import { IconX } from './Icons';
import { wsUrl } from './k8s';
import { t } from './i18n';
import { HelpLink } from './ui';

// VNC through the proxy: ws://localhost/k8s/{ctx}/apis/subresources.kubevirt.io/v1/.../vnc
// KubeVirt expects the "plain.kubevirt.io" websocket subprotocol (raw RFB bytes).
export function Vnc({ ctx, ns, name, onClose }: { ctx: string; ns: string; name: string; onClose: () => void }) {
  const el = useRef<HTMLDivElement>(null);
  const rfbRef = useRef<any>(null);
  const [state, setState] = useState('connecting…');

  useEffect(() => {
    const url = wsUrl(ctx, `/apis/subresources.kubevirt.io/v1/namespaces/${ns}/virtualmachineinstances/${name}/vnc`);
    const rfb = new RFB(el.current!, url, { wsProtocols: ['plain.kubevirt.io'] });
    rfb.scaleViewport = true;
    rfb.addEventListener('connect', () => setState('connected'));
    rfb.addEventListener('disconnect', (e: any) => setState(e.detail?.clean ? 'disconnected' : 'connection lost'));
    rfbRef.current = rfb;
    return () => rfb.disconnect();
  }, [ctx, ns, name]);

  return (
    <div className="modal-backdrop">
      <div className="modal">
        <div className="modal-head">
          <h2>{name}</h2>
          <span className="muted">VNC</span>
          <span className={`pill ${state === 'connected' ? 'live' : state === 'connecting…' ? 'warn' : 'down'}`}>{t(state)}</span>
          <span className="spacer" />
          <HelpLink topic="consoles" newTab />
          <button className="btn btn-sm" onClick={() => rfbRef.current?.sendCtrlAltDel()}>Ctrl+Alt+Del</button>
          <button className="icon-btn" onClick={onClose} aria-label={t('Close')}><IconX /></button>
        </div>
        <div ref={el} className="vnc" />
      </div>
    </div>
  );
}
