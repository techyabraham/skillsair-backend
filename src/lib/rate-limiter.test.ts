import { test } from 'node:test'
import assert from 'node:assert/strict'
import { accountIdentity, generalRateLimitKeys, skipsGeneralLimit } from './rate-limiter.js'
import { trustedBffClientIp } from '../middleware/validate.js'

const headers = (values: Record<string, string>) => ({ get: (name: string) => values[name.toLowerCase()] ?? null })
const SECRET = 'a'.repeat(40)

test('sign-in limits count per account: the same email in any case, never the address itself', () => {
  assert.equal(accountIdentity('Tobi@Example.com '), accountIdentity('tobi@example.com'))
  assert.notEqual(accountIdentity('tobi@example.com'), accountIdentity('ada@example.com'))
  assert.ok(!accountIdentity('tobi@example.com').includes('tobi'))
})

test('the frontend’s visitor IP is trusted only with the matching BFF key', () => {
  process.env.BFF_SHARED_SECRET = SECRET
  assert.equal(trustedBffClientIp(headers({ 'x-skillsair-bff-key': SECRET, 'x-skillsair-client-ip': '102.89.1.2' })), '102.89.1.2')
  assert.equal(trustedBffClientIp(headers({ 'x-skillsair-bff-key': `${SECRET.slice(1)}$`, 'x-skillsair-client-ip': '102.89.1.2' })), null)
  assert.equal(trustedBffClientIp(headers({ 'x-skillsair-bff-key': 'short', 'x-skillsair-client-ip': '102.89.1.2' })), null)
  assert.equal(trustedBffClientIp(headers({ 'x-skillsair-client-ip': '102.89.1.2' })), null)
  process.env.BFF_SHARED_SECRET = ''
  assert.equal(trustedBffClientIp(headers({ 'x-skillsair-bff-key': SECRET, 'x-skillsair-client-ip': '102.89.1.2' })), null)
})

test('signed-in learners get their own general budget, with a looser per-IP backstop', () => {
  assert.deepEqual(generalRateLimitKeys('102.89.1.2', null), [{ key: 'general:102.89.1.2', limit: 300 }])
  assert.deepEqual(generalRateLimitKeys('102.89.1.2', 'Bearer short'), [{ key: 'general:102.89.1.2', limit: 300 }])
  const a = generalRateLimitKeys('102.89.1.2', 'Bearer eyJhbGciOiJIUzI1NiJ9.learner-a.sig')
  const b = generalRateLimitKeys('102.89.1.2', 'Bearer eyJhbGciOiJIUzI1NiJ9.learner-b.sig')
  assert.equal(a.length, 2)
  assert.notEqual(a[0]!.key, b[0]!.key, 'two learners on one mobile network have separate budgets')
  assert.equal(a[0]!.limit, 300)
  assert.deepEqual(a[1], { key: 'general:ip-signed-in:102.89.1.2', limit: 3000 })
  assert.ok(!a[0]!.key.includes('learner-a'), 'the token itself never appears in a key')
})

test('only lesson video and caption pieces skip the general limit', () => {
  assert.equal(skipsGeneralLimit('/api/stream/42'), true)
  assert.equal(skipsGeneralLimit('/api/stream/42/captions/en.vtt'), true)
  assert.equal(skipsGeneralLimit('/api/users/login'), false)
  assert.equal(skipsGeneralLimit('/api/streamer'), false)
})
