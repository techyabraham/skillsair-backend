import { describe, expect, it } from 'vitest'
import { DEFAULT_FOLLOW_UPS, renderFollowUp, resumeLink, scholarshipDeadline, stageForStatus, templateFor, whatsappChatLink } from './whatsapp-followup.js'

const NOW = Date.parse('2026-12-10T12:00:00Z')

describe('WhatsApp follow-up messages', () => {
  it('picks the message for each applicant stage', () => {
    expect(stageForStatus('offer_viewed')).toBe('offerViewed')
    expect(stageForStatus('account_created')).toBe('accountCreated')
    expect(stageForStatus('contacted')).toBe('newApplicant')
    expect(stageForStatus('lost')).toBeNull()
  })

  it('fills in name, programme, link and deadline', () => {
    const text = renderFollowUp(DEFAULT_FOLLOW_UPS.accountCreated!, { name: 'Iyunade', programme: 'Data Analysis', link: 'skillsair.com/r/UhJJibsqkz', deadline: 'Friday 19 December' })
    expect(text).toMatch(/^Hi Iyunade, this is Abraham/)
    expect(text).toContain('enrolling for *Data Analysis*')
    expect(text).toContain('open until *Friday 19 December*')
    expect(text).toContain('skillsair.com/r/UhJJibsqkz')
    expect(text).not.toMatch(/\{\w+\}/)
  })

  it('leaves out the deadline line when there is no open deadline, and uses fallbacks', () => {
    const text = renderFollowUp(DEFAULT_FOLLOW_UPS.offerViewed!, { name: '', programme: null, link: null, deadline: null })
    expect(text).toMatch(/^Hi there,/)
    expect(text).toContain('a SkillsAir programme')
    expect(text).toContain('skillsair.com/apply')
    expect(text).not.toContain('open until')
    expect(text).not.toMatch(/\n{3,}/)
  })

  it('uses the Studio text when set and the standard text when empty', () => {
    expect(templateFor('offerViewed', { offerViewed: 'Custom {name}' })).toBe('Custom {name}')
    expect(templateFor('offerViewed', { offerViewed: '  ' })).toBe(DEFAULT_FOLLOW_UPS.offerViewed)
    expect(templateFor('paid', {})).toBeNull()
    expect(templateFor(null, {})).toBeNull()
  })

  it('shows the deadline only while the window is open and the date is ahead', () => {
    expect(scholarshipDeadline({ isOpen: true, closesAt: '2026-12-19T22:59:00Z' }, NOW)).toBe('Saturday 19 December')
    expect(scholarshipDeadline({ isOpen: true, closesAt: '2026-11-30T22:59:00Z' }, NOW)).toBeNull()
    expect(scholarshipDeadline({ isOpen: false, closesAt: '2026-12-19T22:59:00Z' }, NOW)).toBeNull()
  })

  it('builds the resume link and the wa.me link', () => {
    expect(resumeLink('UhJJibsqkz', 'https://skillsair.com/')).toBe('skillsair.com/r/UhJJibsqkz')
    expect(resumeLink(null)).toBeNull()
    expect(whatsappChatLink('2348031234567', 'Hi Ada & co')).toBe('https://wa.me/2348031234567?text=Hi%20Ada%20%26%20co')
    expect(whatsappChatLink('2348031234567', null)).toBe('https://wa.me/2348031234567')
  })
})
