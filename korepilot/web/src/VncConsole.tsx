import { useEffect, useRef, useState } from 'react'
import RFB from '@novnc/novnc'
import { consoleURL, KUBEVIRT_WS_PROTOCOL } from './api'

type State = 'connecting' | 'connected' | 'disconnected'

export function VncConsole({ ns, name }: { ns: string; name: string }) {
  const screen = useRef<HTMLDivElement>(null)
  const rfb = useRef<RFB | null>(null)
  const [state, setState] = useState<State>('connecting')
  const [attempt, setAttempt] = useState(0)
  const [scale, setScale] = useState(true)

  useEffect(() => {
    if (!screen.current) return
    setState('connecting')
    const r = new RFB(screen.current, consoleURL(ns, name, 'vnc'), { wsProtocols: [KUBEVIRT_WS_PROTOCOL] })
    r.scaleViewport = scale
    r.resizeSession = false
    r.background = '#111'
    r.addEventListener('connect', () => setState('connected'))
    r.addEventListener('disconnect', () => setState('disconnected'))
    rfb.current = r
    return () => {
      try {
        r.disconnect()
      } catch {
        /* already closed */
      }
      rfb.current = null
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ns, name, attempt])

  useEffect(() => {
    if (rfb.current) rfb.current.scaleViewport = scale
  }, [scale])

  return (
    <div className="console">
      <div className="console-bar">
        <span className={`dot dot-${state}`} /> {state}
        <div className="spacer" />
        <label className="check">
          <input type="checkbox" checked={scale} onChange={(e) => setScale(e.target.checked)} /> Fit to window
        </label>
        <button className="btn" disabled={state !== 'connected'} onClick={() => rfb.current?.sendCtrlAltDel()}>
          Ctrl+Alt+Del
        </button>
        <button className="btn" onClick={() => setAttempt((a) => a + 1)}>
          Reconnect
        </button>
      </div>
      <div className="vnc-screen" ref={screen} />
    </div>
  )
}
