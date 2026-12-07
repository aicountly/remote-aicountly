import logo from '../features/welcome/assets/remote-logo.webp'

/**
 * The product mark: the approved AICountly Remote logo (the 2026-12 brand
 * handoff — the same file the welcome screen and the application icon are
 * made from) beside the name.
 *
 * The name and nothing else. A "for Windows" pill and the version number used
 * to sit beside it, and with them the header needed more width than the
 * window opens at: the name, the pill and half the tabs each broke onto two
 * lines. Both are in App settings → About, which is where somebody is asked
 * to read them out.
 */
export function Brand() {
  return (
    <div className="app__brand">
      <img className="app__brand-logo" src={logo} width={28} height={28} alt="" />
      <span>AICountly Remote</span>
    </div>
  )
}

/** The Remote product mark. `currentColor`, legible at 16–22px. */
export function RemoteMark({ size = 20 }: { size?: number }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.8"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      focusable="false"
    >
      <rect x="2.5" y="4.5" width="19" height="12" rx="2" />
      <path d="M8.5 20.5h7" />
      <path d="M12 16.5v4" />
      <path d="M9 10.5a4 4 0 0 1 6 0" />
      <path d="M11 12.6a1.5 1.5 0 0 1 2 0" />
    </svg>
  )
}
