import { useEffect, useState } from 'react'

/**
 * How often a list showing who is online is read again while it is on
 * screen. A computer counts as offline three minutes after its last
 * heartbeat (sent once a minute), so a list read once and left open was
 * wrong within minutes.
 */
export const LIVE_REFRESH_MS = 30_000

/**
 * A number that goes up when the page is looked at again (tab shown, window
 * focused) and every {@link LIVE_REFRESH_MS} while it stays in view. Put it
 * in a loading effect's dependencies to read the list again quietly. Nothing
 * ticks while the page is hidden: nobody is looking, and the next look reads
 * it at once. Starts at 0, so the first load is the effect's own.
 */
export function useLiveTick(everyMs: number = LIVE_REFRESH_MS): number {
  const [tick, setTick] = useState(0)

  useEffect(() => {
    const again = () => {
      if (document.visibilityState === 'visible') setTick((count) => count + 1)
    }

    document.addEventListener('visibilitychange', again)
    window.addEventListener('focus', again)
    const timer = setInterval(again, everyMs)

    return () => {
      document.removeEventListener('visibilitychange', again)
      window.removeEventListener('focus', again)
      clearInterval(timer)
    }
  }, [everyMs])

  return tick
}
