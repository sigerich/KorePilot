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
// A serial line carries no window size: the guest's shell assumes 80 columns (Ubuntu's serial getty sets 80x24) and
// redraws long lines over themselves. So the console tells it, with `stty rows R cols C` typed at a shell prompt:
// by itself ("Auto-fit": once the output stops on a line ending in "$ " or "# ", whenever the guest hasn't been
// given the current size yet, so again after a resize), or with "Fit to window". A leading space keeps it out of
// bash's history (HISTCONTROL=ignoreboth, Ubuntu's default).
const AUTO_KEY = 'korepilot.serial.autofit';
// Colors, cursor moves and window titles around a prompt
const ANSI = /\x1b\[[0-9;?]*[ -\/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b[()][0-9A-Za-z]/g;
const PROMPT = /[$#] $/;
export function Serial({ ctx, ns, name, onClose }: { ctx: string; ns: string; name: string; onClose: () => void }) {
  const el = useRef<HTMLDivElement>(null);
  const [state, setState] = useState('connecting…');
  const [attempt, setAttempt] = useState(0);
  const [size, setSize] = useState<{ cols: number; rows: number }>();
  const send = useRef<(s: string) => void>(() => undefined);
  const [auto, setAuto] = useState(() => localStorage.getItem(AUTO_KEY) !== 'false');
  const autoRef = useRef(auto);
  autoRef.current = auto;
  const told = useRef<string | undefined>(undefined); // the size the guest was last given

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
    // The output's last line, as text: auto-fit looks for a shell prompt there once the guest is quiet.
    const dec = new TextDecoder();
    let tail = '';
    let idle: ReturnType<typeof setTimeout> | undefined;
    const fitGuest = () => {
      told.current = `${term.rows}x${term.cols}`;
      if (ws.readyState === WebSocket.OPEN) ws.send(enc.encode(`\x15 stty rows ${term.rows} cols ${term.cols}\r`));
    };
    const maybeFit = () => {
      if (!autoRef.current || told.current === `${term.rows}x${term.cols}`) return;
      const line = tail.replace(ANSI, '').split(/[\r\n]/).pop() ?? '';
      if (line.length < 200 && PROMPT.test(line)) fitGuest();
    };
    const sawLogin = (text: string) => {
      // A new login (getty) resets the line to 80x24: tell the next shell again.
      if (/login: *\r?$/m.test(text.replace(ANSI, ''))) told.current = undefined;
    };
    ws.onmessage = (e) => {
      const data = typeof e.data === 'string' ? e.data : new Uint8Array(e.data);
      term.write(data);
      const text = typeof data === 'string' ? data : dec.decode(data, { stream: true });
      tail = (tail + text).slice(-400);
      sawLogin(tail.slice(-text.length - 20));
      clearTimeout(idle);
      idle = setTimeout(maybeFit, 400);
    };
    ws.onclose = (e) => setState(e.wasClean ? 'disconnected' : 'connection lost');
    ws.onerror = () => setState('connection lost');
    const sub = term.onData((d) => ws.readyState === WebSocket.OPEN && ws.send(enc.encode(d)));
    send.current = () => { fitGuest(); term.focus(); };
    setSize({ cols: term.cols, rows: term.rows });
    const rs = term.onResize(({ cols, rows }) => {
      setSize({ cols, rows });
      // still at a prompt: tell the guest now; otherwise at the next prompt
      clearTimeout(idle);
      idle = setTimeout(maybeFit, 400);
    });

    const ro = new ResizeObserver(() => fit.fit());
    ro.observe(el.current!);

    return () => {
      ro.disconnect();
      sub.dispose();
      rs.dispose();
      clearTimeout(idle);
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
            <>
              <label className="inline-check" title={t('At a shell prompt, tell the guest the window size by itself (again after a resize)')}>
                <input type="checkbox" checked={auto} onChange={(e) => { setAuto(e.target.checked); localStorage.setItem(AUTO_KEY, String(e.target.checked)); }} />
                {t('Auto-fit')}
              </label>
              <button
                className="btn btn-sm"
                title={t('Types "stty rows {r} cols {c}" in the guest, so its shell uses the whole window. Use it at a shell prompt, after logging in; again after resizing the window.', { r: size.rows, c: size.cols })}
                // Ctrl-U first: the command replaces whatever was typed on the line
                onClick={() => send.current('')}
              >
                {t('Fit to window')} <span className="muted">{size.cols}×{size.rows}</span>
              </button>
            </>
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
