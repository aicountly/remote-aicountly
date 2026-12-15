import { afterEach, describe, expect, it } from 'vitest'

import { getGuestToken, setGuestToken } from '../services/api/client'
import { captureCustomerCareHandoff } from './customerCareHandoff'

function at(path: string): Location {
  window.history.replaceState(null, '', path)
  return window.location
}

describe('AICOUNTLY customer care arriving from Flow', () => {
  afterEach(() => {
    setGuestToken(null)
    window.history.replaceState(null, '', '/')
  })

  it('keeps the guest credential for this tab and takes it out of the address', () => {
    expect(captureCustomerCareHandoff(at('/room/abc-123#cc=guest.payload.sig'))).toBe(true)

    expect(getGuestToken()).toBe('guest.payload.sig')
    expect(window.location.pathname).toBe('/room/abc-123')
    expect(window.location.hash).toBe('')
  })

  it('ignores it anywhere but a room, and anything that is not a guest credential', () => {
    expect(captureCustomerCareHandoff(at('/join?x=1#cc=guest.payload.sig'))).toBe(false)
    expect(captureCustomerCareHandoff(at('/room/abc-123#cc=ses_key_from_somewhere'))).toBe(false)
    expect(captureCustomerCareHandoff(at('/room/abc-123'))).toBe(false)

    expect(getGuestToken()).toBeNull()
  })
})
