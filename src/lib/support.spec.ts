import crypto from 'node:crypto'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { resetFakeRedis } from '../test/fake-redis.js'
import {
  CODE_MAX_ATTEMPTS,
  chatIdentifier,
  chatIdentifierHash,
  checkEmailCode,
  generateCode,
  isSupportAgentToken,
  maskEmail,
  storeEmailCode,
  supportApiEnabled,
} from './support.js'

const TOKEN = 'a'.repeat(64)

describe('support API token', () => {
  const previous = process.env.SUPPORT_API_TOKEN
  afterEach(() => {
    process.env.SUPPORT_API_TOKEN = previous
  })

  it('is off without a token of at least 32 characters', () => {
    delete process.env.SUPPORT_API_TOKEN
    expect(supportApiEnabled()).toBe(false)
    process.env.SUPPORT_API_TOKEN = 'short'
    expect(supportApiEnabled()).toBe(false)
    expect(isSupportAgentToken('Bearer short')).toBe(false)
  })

  it('accepts only the exact bearer token', () => {
    process.env.SUPPORT_API_TOKEN = TOKEN
    expect(isSupportAgentToken(`Bearer ${TOKEN}`)).toBe(true)
    expect(isSupportAgentToken(`Bearer ${'b'.repeat(64)}`)).toBe(false)
    expect(isSupportAgentToken(`Bearer ${TOKEN}x`)).toBe(false)
    expect(isSupportAgentToken(TOKEN)).toBe(false)
    expect(isSupportAgentToken(null)).toBe(false)
  })
})

describe('maskEmail', () => {
  it('keeps the first two letters and the domain', () => {
    expect(maskEmail('adaeze.o@gmail.com')).toBe('ad****@gmail.com')
    expect(maskEmail('a@x.com')).toBe('a****@x.com')
    expect(maskEmail('not-an-email')).toBe('****')
  })
})

describe('email codes', () => {
  beforeEach(() => {
    resetFakeRedis()
    process.env.SUPPORT_API_TOKEN = TOKEN
  })

  it('makes 6-digit codes', () => {
    for (let i = 0; i < 50; i++) expect(generateCode()).toMatch(/^\d{6}$/)
  })

  it('accepts the right code once, for the same conversation and address only', async () => {
    await storeEmailCode('conv-1', 'Ada@X.com', '123456')
    expect(await checkEmailCode('conv-2', 'ada@x.com', '123456')).toBe('expired')
    expect(await checkEmailCode('conv-1', 'ada@x.com', '123456')).toBe('ok')
    expect(await checkEmailCode('conv-1', 'ada@x.com', '123456')).toBe('expired')
  })

  it('locks after too many wrong tries', async () => {
    await storeEmailCode('conv-1', 'ada@x.com', '123456')
    for (let i = 1; i < CODE_MAX_ATTEMPTS; i++) expect(await checkEmailCode('conv-1', 'ada@x.com', '000000')).toBe('wrong')
    expect(await checkEmailCode('conv-1', 'ada@x.com', '000000')).toBe('locked')
    expect(await checkEmailCode('conv-1', 'ada@x.com', '123456')).toBe('expired')
  })
})

describe('website chat identity', () => {
  it('matches the HMAC Chatwoot computes', () => {
    const identifier = chatIdentifier(42)
    expect(identifier).toBe('skillsair-user-42')
    expect(chatIdentifierHash(identifier, 'secret')).toBe(crypto.createHmac('sha256', 'secret').update('skillsair-user-42').digest('hex'))
  })
})
