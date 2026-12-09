/**
 * Remote 2.0 appearance: System, Light or Dark, for the whole window.
 *
 * The same choice the welcome screen offers (and stores, as `remote.theme`), so picking Dark there
 * and signing in finds the workspace dark too. It is applied as `data-theme` on <html>, which
 * `styles/tokens.css` reads; "system" follows the operating system's own setting.
 */
import { readTheme, writeTheme, type ThemePreference } from '../features/welcome/WelcomeScreen'

export type { ThemePreference }

/** Put the person's choice on the document. */
export function applyTheme(theme: ThemePreference, root: HTMLElement = document.documentElement): void {
  root.dataset.theme = theme
}

/** System, then Light, then Dark, then System again: what "Switch appearance" steps through. */
export function nextTheme(current: ThemePreference): ThemePreference {
  return current === 'system' ? 'light' : current === 'light' ? 'dark' : 'system'
}

/** The label the sidebar shows for the current choice. */
export function themeLabel(theme: ThemePreference): string {
  return theme === 'system' ? 'Appearance: System' : theme === 'light' ? 'Appearance: Light' : 'Appearance: Dark'
}

export { readTheme, writeTheme }
