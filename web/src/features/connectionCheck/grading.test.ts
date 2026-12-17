import { describe, expect, it } from 'vitest'

import { gradeNode, overallGrade } from './grading'

const base = { reachable: true, rttMs: 20, jitterMs: 3, lossPct: 0, downKbps: 9000 }

describe('grading a relay region', () => {
  it('is excellent when every figure is', () => {
    expect(gradeNode(base)).toBe('EXCELLENT')
  })

  it('takes the worst figure: heavy loss spoils an otherwise excellent connection', () => {
    expect(gradeNode({ ...base, lossPct: 7 })).toBe('POOR')
    expect(gradeNode({ ...base, rttMs: 120 })).toBe('FAIR')
    expect(gradeNode({ ...base, downKbps: 2500 })).toBe('GOOD')
  })

  it('ignores what could not be measured, and fails what could not connect', () => {
    expect(gradeNode({ ...base, downKbps: null, jitterMs: null })).toBe('EXCELLENT')
    expect(gradeNode({ reachable: true, rttMs: null, jitterMs: null, lossPct: null, downKbps: null })).toBe('FAIR')
    expect(gradeNode({ ...base, reachable: false })).toBe('FAILED')
  })
})

describe('the overall grade', () => {
  it('is the best reachable region, because sessions use that one', () => {
    expect(overallGrade([{ grade: 'POOR' }, { grade: 'GOOD' }])).toBe('GOOD')
    expect(overallGrade([{ grade: 'FAILED' }, { grade: 'FAIR' }])).toBe('FAIR')
  })

  it('fails only when no region could be reached', () => {
    expect(overallGrade([{ grade: 'FAILED' }, { grade: 'FAILED' }])).toBe('FAILED')
    expect(overallGrade([])).toBe('FAILED')
  })
})
