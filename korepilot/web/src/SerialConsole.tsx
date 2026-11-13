import { useEffect, useRef, useState } from 'react'
import { Terminal } from '@xterm/xterm'
import { FitAddon } from '@xterm/addon-fit'
import '@xterm/xterm/css/xterm.css'
import { consoleURL, KUBEVIRT_WS_PROTOCOL } from './api'

type State = 'connecting' | 'connected' | 'disconnected'

export function SerialConsole({ ns, name }: { ns: string; name: string }) {
  const el = useRef<HTMLDivElement>(null)
  const [state, setState] = useState<State>('connecting')
  const [attempt, setAttempt] = useState(0)

  useEffect(() => {
    if (!el.current) return
    const term = new Terminal({ cursorBlink: true, fontSize: 14, fontFamily: 'ui-monospace, Menlo, Consolas, monospace', scrollback: 5000 })
    const fit = new FitAddon()
    term.loadAddon(fit)
    term.open(el.current)
    fit.fit()
    const onResize = () => fit.fit()
    window.addEventListener('resize', onResize)

    setState('connecting')
    const ws = new WebSocket(consoleURL(ns, name, 'console'), [KUBEVIRT_WS_PROTOCOL])
    ws.binaryType = 'arraybuffer'
    const enc = new TextEncoder()
    ws.onopen = () => {
      setState('connected')
      term.focus()
      ws.send(enc.encode('\r')) // wake up the getty prompt
    }
    ws.onmessage = (e) => term.write(typeof e.data === 'string' ? e.data : new Uint8Array(e.data))
    ws.onclose = () => {
      setState('disconnected')
      term.write('\r\n\x1b[33m[disconnected]\x1b[0m\r\n')
    }
    const sub = term.onData((d) => ws.readyState === WebSocket.OPEN && ws.send(enc.encode(d)))

    return () => {
      sub.dispose()
      window.removeEventListener('resize', onResize)
      ws.onclose = null
      ws.close()
      term.dispose()
    }
  }, [ns, name, attempt])

  return (
    <div className="console">
      <div className="console-bar">
        <span className={`dot dot-${state}`} /> {state}
        <span className="muted small">serial console (ttyS0) — the guest needs a getty / console=ttyS0</span>
        <div className="spacer" />
        <button className="btn" onClick={() => setAttempt((a) => a + 1)}>
          Reconnect
        </button>
      </div>
      <div className="term" ref={el} />
    </div>
  )
}
