import { act, renderHook } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

/**
 * Remote 2.3.0: the account card is asked for again after a failure, so a read that comes before
 * the device credential (the moment the app opens) or during a network blip no longer leaves the
 * menu on "?" until the next sign-in.
 */

const bridge = vi.hoisted(() => ({ ownerAccount: vi.fn(), openManageProfile: vi.fn(), describeError: vi.fn() }))
vi.mock('../services/tauri', () => bridge)

const { useOwnerAccount, ACCOUNT_RETRY_MS } = await import('./AccountMenu')

const OWNER = { name: 'Meera Shah', email: 'meera@example.test', custId: '48213', mobileMasked: null, photo: null }

const settle = async () => {
  for (let i = 0; i < 5; i += 1) await act(async () => undefined)
}

describe('useOwnerAccount', () => {
  beforeEach(() => {
    vi.useFakeTimers()
    bridge.ownerAccount.mockReset()
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  it('says it is loading, then asks again after each failure, waiting longer each time, until it succeeds', async () => {
    bridge.ownerAccount
      .mockRejectedValueOnce('This computer is not signed in to AICountly Remote yet.')
      .mockRejectedValueOnce('The server could not be reached.')
      .mockResolvedValueOnce({ owner: OWNER })

    const { result } = renderHook(() => useOwnerAccount(true, 'start'))
    expect(result.current.loading).toBe(true)

    await settle()
    expect(bridge.ownerAccount).toHaveBeenCalledTimes(1)
    expect(result.current).toMatchObject({ account: null, loading: false })

    // Not before the first wait is over.
    await act(async () => vi.advanceTimersByTime(ACCOUNT_RETRY_MS[0] - 1))
    expect(bridge.ownerAccount).toHaveBeenCalledTimes(1)
    await act(async () => vi.advanceTimersByTime(1))
    await settle()
    expect(bridge.ownerAccount).toHaveBeenCalledTimes(2)

    // The second wait is longer.
    await act(async () => vi.advanceTimersByTime(ACCOUNT_RETRY_MS[0]))
    expect(bridge.ownerAccount).toHaveBeenCalledTimes(2)
    await act(async () => vi.advanceTimersByTime(ACCOUNT_RETRY_MS[1] - ACCOUNT_RETRY_MS[0]))
    await settle()
    expect(bridge.ownerAccount).toHaveBeenCalledTimes(3)
    expect(result.current.account).toEqual(OWNER)

    // Once known, it is not asked again on its own.
    await act(async () => vi.advanceTimersByTime(10 * ACCOUNT_RETRY_MS[ACCOUNT_RETRY_MS.length - 1]))
    expect(bridge.ownerAccount).toHaveBeenCalledTimes(3)
  })

  it('asks at once when told to retry, and again when the reload key changes', async () => {
    bridge.ownerAccount.mockRejectedValueOnce('offline').mockResolvedValue({ owner: OWNER })

    const { result, rerender } = renderHook(({ key }) => useOwnerAccount(true, key), { initialProps: { key: 'a' } })
    await settle()
    expect(result.current.account).toBeNull()

    act(() => result.current.retry())
    await settle()
    expect(bridge.ownerAccount).toHaveBeenCalledTimes(2)
    expect(result.current.account).toEqual(OWNER)

    rerender({ key: 'b' })
    await settle()
    expect(bridge.ownerAccount).toHaveBeenCalledTimes(3)
  })

  it('asks nothing while signed out', async () => {
    const { result } = renderHook(() => useOwnerAccount(false, 'x'))
    await settle()
    await act(async () => vi.advanceTimersByTime(120_000))

    expect(bridge.ownerAccount).not.toHaveBeenCalled()
    expect(result.current).toMatchObject({ account: null, loading: false })
  })
})
