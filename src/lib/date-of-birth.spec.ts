import { describe, expect, it } from 'vitest'
import { ageOn, isDateOfBirth } from './date-of-birth.js'

const today = new Date('2026-12-23T12:00:00Z')

describe('date of birth', () => {
  it('works out age by the calendar date', () => {
    expect(ageOn('2000-12-23', today)).toBe(26)
    expect(ageOn('2000-12-24', today)).toBe(25)
  })
  it('rejects dates that do not exist', () => {
    expect(ageOn('2001-02-29', today)).toBeNull()
    expect(ageOn('23/12/2000', today)).toBeNull()
  })
  it('accepts ages 10 to 100 and rejects likely typos', () => {
    expect(isDateOfBirth('2016-12-23', today)).toBe(true)
    expect(isDateOfBirth('2020-01-01', today)).toBe(false)
    expect(isDateOfBirth('1900-01-01', today)).toBe(false)
  })
})
