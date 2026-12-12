import { useCallback, useEffect, useState } from 'react'

import { askUnattendedAccess, fetchUnattendedAccess, giveUpUnattendedAccess } from '../../services/api/remote'
import { dropUnattendedKey, keepUnattendedKey, unattendedKey } from '../../services/unattendedKeys'
import type { UnattendedAccessHeld } from '../../types/remote'

/** While a request waits, how often to look whether it was answered. */
const POLL_MS = 15_000

/** What this person may open with nobody there, as far as one computer is concerned. */
export interface UnattendedStanding {
  /** The access asked for from here, or null. */
  access: UnattendedAccessHeld | null
  key: string | null
  /** They have it, but asked from another computer or browser of theirs. */
  elsewhere: boolean
}

const digitsOf = (value: string) => value.replace(/\D/g, '')

/**
 * Somebody's unattended access to other people's computers: what there is, how
 * one Remote ID stands, asking (or renewing) and giving up. `list` is null until
 * it has loaded; a failed load leaves it null and says so in `failed`.
 */
export function useUnattendedAccess() {
  const [list, setList] = useState<UnattendedAccessHeld[] | null>(null)
  const [failed, setFailed] = useState(false)

  const reload = useCallback(async () => {
    try {
      const { access } = await fetchUnattendedAccess()
      setList(access)
      setFailed(false)
    } catch {
      setFailed(true)
    }
  }, [])

  useEffect(() => {
    void reload()
  }, [reload])

  const waiting = list?.some((access) => access.waiting && unattendedKey(access.uuid) !== null) ?? false
  useEffect(() => {
    if (!waiting) return
    const timer = window.setInterval(() => void reload(), POLL_MS)
    return () => window.clearInterval(timer)
  }, [waiting, reload])

  const standing = useCallback(
    (remoteId: string): UnattendedStanding => {
      const there = (list ?? []).filter((access) => digitsOf(access.remoteId ?? '') === digitsOf(remoteId))
      const access = there.find((candidate) => unattendedKey(candidate.uuid) !== null) ?? null
      const key = access ? unattendedKey(access.uuid) : null

      return { access, key, elsewhere: there.some((candidate) => candidate !== access && candidate.state === 'ACTIVE') }
    },
    [list],
  )

  const ask = useCallback(
    async (remoteId: string) => {
      const { access, key } = await askUnattendedAccess(digitsOf(remoteId), standing(remoteId).key)
      keepUnattendedKey(access.uuid, key)
      await reload()
    },
    [standing, reload],
  )

  const giveUp = useCallback(
    async (access: UnattendedAccessHeld) => {
      await giveUpUnattendedAccess(access.uuid)
      dropUnattendedKey(access.uuid)
      await reload()
    },
    [reload],
  )

  return { list, failed, reload, standing, ask, giveUp }
}
