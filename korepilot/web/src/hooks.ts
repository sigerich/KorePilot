import { useCallback, useEffect, useRef, useState } from 'react'

/** Fetch now and every `intervalMs` (paused while the tab is hidden). */
export function usePoll<T>(fn: () => Promise<T>, deps: unknown[], intervalMs = 3000) {
  const [data, setData] = useState<T | undefined>(undefined)
  const [error, setError] = useState<string | undefined>(undefined)
  const [loading, setLoading] = useState(true)
  const fnRef = useRef(fn)
  fnRef.current = fn
  const gen = useRef(0)

  const reload = useCallback(async () => {
    const g = gen.current
    try {
      const d = await fnRef.current()
      if (g !== gen.current) return // deps changed meanwhile
      setData(d)
      setError(undefined)
    } catch (e) {
      if (g !== gen.current) return
      setError(e instanceof Error ? e.message : String(e))
    } finally {
      if (g === gen.current) setLoading(false)
    }
  }, [])

  useEffect(() => {
    gen.current++
    setData(undefined)
    setLoading(true)
    reload()
    if (intervalMs <= 0) return
    const id = setInterval(() => {
      if (document.visibilityState === 'visible') reload()
    }, intervalMs)
    return () => clearInterval(id)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [...deps, intervalMs])

  return { data, error, loading, reload }
}

/** Hash routing: #/ , #/vm/<ns>/<name>[/<tab>] , #/create */
export function useRoute(): string[] {
  const parse = () =>
    location.hash
      .replace(/^#\/?/, '')
      .split('/')
      .filter(Boolean)
      .map(decodeURIComponent)
  const [route, setRoute] = useState(parse)
  useEffect(() => {
    const on = () => setRoute(parse())
    window.addEventListener('hashchange', on)
    return () => window.removeEventListener('hashchange', on)
  }, [])
  return route
}

export const go = (...parts: string[]) => {
  location.hash = '/' + parts.map(encodeURIComponent).join('/')
}

/** localStorage-backed state (wrapped: storage may be unavailable) */
export function useStored(key: string, initial: string): [string, (v: string) => void] {
  const [v, setV] = useState(() => {
    try {
      return localStorage.getItem(key) ?? initial
    } catch {
      return initial
    }
  })
  const set = (nv: string) => {
    setV(nv)
    try {
      localStorage.setItem(key, nv)
    } catch {
      /* ignore */
    }
  }
  return [v, set]
}

export function age(iso: string): string {
  const s = Math.max(0, (Date.now() - new Date(iso).getTime()) / 1000)
  if (s < 60) return `${Math.floor(s)}s`
  if (s < 3600) return `${Math.floor(s / 60)}m`
  if (s < 86400) return `${Math.floor(s / 3600)}h`
  return `${Math.floor(s / 86400)}d`
}
