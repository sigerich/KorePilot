import { useEffect, useState } from 'react'

type Toast = { id: number; kind: 'ok' | 'err'; text: string }
let next = 1
const listeners = new Set<(t: Toast) => void>()

export const toast = {
  ok: (text: string) => listeners.forEach((l) => l({ id: next++, kind: 'ok', text })),
  err: (text: string) => listeners.forEach((l) => l({ id: next++, kind: 'err', text })),
}

export function Toasts() {
  const [items, setItems] = useState<Toast[]>([])
  useEffect(() => {
    const on = (t: Toast) => {
      setItems((xs) => [...xs, t])
      setTimeout(() => setItems((xs) => xs.filter((x) => x.id !== t.id)), t.kind === 'err' ? 8000 : 3500)
    }
    listeners.add(on)
    return () => {
      listeners.delete(on)
    }
  }, [])
  return (
    <div className="toasts" role="status">
      {items.map((t) => (
        <div key={t.id} className={`toast toast-${t.kind}`} onClick={() => setItems((xs) => xs.filter((x) => x.id !== t.id))}>
          {t.text}
        </div>
      ))}
    </div>
  )
}
