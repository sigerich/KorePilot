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
// A serial line carries no window size: the guest's shell assumes 80 columns (or none) and wraps long lines over
// themselves. "Fit to window" types `stty rows R cols C` at the guest's prompt, for the terminal's current size.
export function Serial({ ctx, ns, name, onClose }: { ctx: string; ns: string; name: string; onClose: () => void }) {
  const el = useRef<HTMLDivElement>(null);
  const [state, setState] = useState('connecting…');
  const [attempt, setAttempt] = useState(0);
  const [size, setSize] = useState<{ cols: number; rows: number }>();
  const send = useRef<(s: string) => void>(() => undefined);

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
    send.current = (d) => { if (ws.readyState === WebSocket.OPEN) ws.send(enc.encode(d)); term.focus(); };
    setSize({ cols: term.cols, rows: term.rows });
    const rs = term.onResize(({ cols, rows }) => setSize({ cols, rows }));

    const ro = new ResizeObserver(() => fit.fit());
    ro.observe(el.current!);

    return () => {
      ro.disconnect();
      sub.dispose();
      rs.dispose();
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
          {state === 'connected' && size && (
            <button
              className="btn btn-sm"
              title={t('Types "stty rows {r} cols {c}" in the guest, so its shell uses the whole window. Use it at a shell prompt, after logging in; again after resizing the window.', { r: size.rows, c: size.cols })}
              // Ctrl-U first: the command replaces whatever was typed on the line
              onClick={() => send.current(`\x15stty rows ${size.rows} cols ${size.cols}\r`)}
            >
              {t('Fit to window')} <span className="muted">{size.cols}×{size.rows}</span>
            </button>
          )}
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
