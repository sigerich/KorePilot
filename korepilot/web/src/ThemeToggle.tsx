import { useEffect } from 'react'
import { useStored } from './hooks'

type Theme = 'auto' | 'light' | 'dark'
const NEXT: Record<Theme, Theme> = { auto: 'light', light: 'dark', dark: 'auto' }
const LABEL: Record<Theme, string> = { auto: 'Auto', light: 'Light', dark: 'Dark' }

const Icon = ({ t }: { t: Theme }) => (
  <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" aria-hidden>
    {t === 'light' && (
      <>
        <circle cx="12" cy="12" r="4" />
        <path d="M12 2v2M12 20v2M4.9 4.9l1.4 1.4M17.7 17.7l1.4 1.4M2 12h2M20 12h2M4.9 19.1l1.4-1.4M17.7 6.3l1.4-1.4" />
      </>
    )}
    {t === 'dark' && <path d="M21 12.8A9 9 0 1 1 11.2 3a7 7 0 0 0 9.8 9.8z" />}
    {t === 'auto' && (
      <>
        <circle cx="12" cy="12" r="9" />
        <path d="M12 3a9 9 0 0 1 0 18z" fill="currentColor" />
      </>
    )}
  </svg>
)

/** Auto (OS setting) → Light → Dark, saved in localStorage; applied as html[data-theme] */
export function ThemeToggle() {
  const [stored, setTheme] = useStored('korepilot.theme', 'auto')
  const theme: Theme = stored === 'light' || stored === 'dark' ? stored : 'auto'
  useEffect(() => {
    if (theme === 'auto') delete document.documentElement.dataset.theme
    else document.documentElement.dataset.theme = theme
  }, [theme])
  return (
    <button className="theme-toggle" title={`Theme: ${LABEL[theme]} (click to change)`} onClick={() => setTheme(NEXT[theme])}>
      <Icon t={theme} /> {LABEL[theme]}
    </button>
  )
}
