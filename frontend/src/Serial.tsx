import { FitAddon } from '@xterm/addon-fit';
import { Terminal } from '@xterm/xterm';
import '@xterm/xterm/css/xterm.css';
import { useEffect, useRef, useState } from 'react';
import { IconX } from './Icons';
import { wsUrl } from './k8s';
import { t } from './i18n';
import { HelpLink } from './ui';

// Serial console through the proxy: ws .../virtualmachineinstances/{name}/console
// Same "plain.kubevirt.io" subprotocol as VNC: raw bytes both ways, binary frames.
export function Serial({ ctx, ns, name, onClose }: { ctx: string; ns: string; name: string; onClose: () => void }) {
  const el = useRef<HTMLDivElement>(null);
  const [state, setState] = useState('connecting…');
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    const css = getComputedStyle(document.documentElement);
    const term = new Terminal({
      cursorBlink: true,
      fontFamily: css.getPropertyValue('--mono'),
      fontSize: 13,
      theme: { background: '#0b1016', foreground: '#e4e9f0', cursor: '#86a9d4', selectionBackground: '#86a9d455' },
    });
    const fit = new FitAddon();
    term.loadAddon(fit);
    term.open(el.current!);
    fit.fit();
    term.focus();

    const ws = new WebSocket(
      wsUrl(ctx, `/apis/subresources.kubevirt.io/v1/namespaces/${ns}/virtualmachineinstances/${name}/console`),
      ['plain.kubevirt.io'],
    );
    ws.binaryType = 'arraybuffer';
    const enc = new TextEncoder();
    ws.onopen = () => {
      setState('connected');
      ws.send(enc.encode('\r')); // nudge the guest so a login prompt shows up
    };
    ws.onmessage = (e) => term.write(typeof e.data === 'string' ? e.data : new Uint8Array(e.data));
    ws.onclose = (e) => setState(e.wasClean ? 'disconnected' : 'connection lost');
    ws.onerror = () => setState('connection lost');
    const sub = term.onData((d) => ws.readyState === WebSocket.OPEN && ws.send(enc.encode(d)));

    const ro = new ResizeObserver(() => fit.fit());
    ro.observe(el.current!);

    return () => {
      ro.disconnect();
      sub.dispose();
      ws.close();
      term.dispose();
    };
  }, [ctx, ns, name, attempt]);

  const tone = state === 'connected' ? 'live' : state === 'connecting…' ? 'warn' : 'down';
  return (
    <div className="modal-backdrop">
      <div className="modal">
        <div className="modal-head">
          <h2>{name}</h2>
          <span className="muted">{t('serial console')}</span>
          <span className={`pill ${tone}`}>{t(state)}</span>
          <span className="spacer" />
          <HelpLink topic="consoles" newTab />
          {tone === 'down' && (
            <button className="btn btn-sm" onClick={() => (setState('connecting…'), setAttempt((a) => a + 1))}>{t('Reconnect')}</button>
          )}
          <button className="icon-btn" onClick={onClose} aria-label={t('Close')}><IconX /></button>
        </div>
        <div ref={el} className="term" />
      </div>
    </div>
  );
}
