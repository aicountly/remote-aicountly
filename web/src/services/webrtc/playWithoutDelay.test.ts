import { describe, expect, it } from 'vitest'

import { playWithoutDelay } from './RemotePeerConnection'

describe('playWithoutDelay', () => {
  it('asks for no jitter buffer under both names a browser may read', () => {
    const receiver = { jitterBufferTarget: null as number | null, playoutDelayHint: null as number | null }

    playWithoutDelay(receiver)

    expect(receiver).toEqual({ jitterBufferTarget: 0, playoutDelayHint: 0 })
  })

  it('leaves a browser with neither setting as it was', () => {
    const receiver = {}

    playWithoutDelay(receiver)
    playWithoutDelay(undefined)

    expect(receiver).toEqual({})
  })

  it('carries on when the browser refuses the value', () => {
    const receiver = Object.defineProperty({}, 'jitterBufferTarget', {
      enumerable: true,
      get: () => null,
      set: () => {
        throw new RangeError('refused')
      },
    })

    expect(() => playWithoutDelay(receiver)).not.toThrow()
  })
})
