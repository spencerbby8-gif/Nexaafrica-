import { describe, it, expect } from 'vitest'
import { createHash } from 'node:crypto'
import { sha256Hex, sha256HexBytes } from '../../src/ingest/sha256'

// Differential parity: the Worker's pure SHA-256 must be byte-identical to
// Node's crypto.createHash('sha256') — the app uses Node's implementation, so
// the Worker port must match it exactly for content_hash / source_id parity.

describe('ingest/sha256 (pure SHA-256 vs node:crypto)', () => {
  it('matches NIST test vectors', () => {
    // NIST FIPS 180-4 / standard vectors
    expect(sha256Hex('')).toBe(
      'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855',
    )
    expect(sha256Hex('abc')).toBe(
      'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad',
    )
    expect(sha256Hex('abcdbcdecdefdefgefghfghighijhijkijkljklmklmnlmnomnopnopq')).toBe(
      '248d6a61d20638b8e5c026930c3e6039a33ce45964ff2167f6ecedd419db06c1',
    )
  })

  it('matches node:crypto at block-size boundaries', () => {
    // 55, 56, 63, 64, 65 bytes exercise padding edge cases
    for (const len of [55, 56, 63, 64, 65, 119, 120, 127, 128, 129]) {
      const input = 'a'.repeat(len)
      const node = createHash('sha256').update(input).digest('hex')
      expect(sha256Hex(input)).toBe(node)
    }
  })

  it('matches node:crypto for unicode and multi-byte content', () => {
    const cases = [
      'héllo wörld 🚀',
      'Nigerian job seekers 💼 — remote roles',
      '中文测试 — job description',
      'éèê ñ ü ß Ø Å',
      'mixed ASCII and 中文 in one string',
    ]
    for (const c of cases) {
      expect(sha256Hex(c)).toBe(createHash('sha256').update(c).digest('hex'))
    }
  })

  it('matches node:crypto for random binary byte arrays', () => {
    // Random binary (not UTF-8 text) — exercises the byte-level path
    for (let trial = 0; trial < 200; trial++) {
      const n = Math.floor(Math.random() * 500)
      const buf = new Uint8Array(n)
      for (let i = 0; i < n; i++) buf[i] = Math.floor(Math.random() * 256)
      const node = createHash('sha256').update(buf).digest('hex')
      expect(sha256HexBytes(buf)).toBe(node)
    }
  })

  it('matches node:crypto for long inputs', () => {
    const big = 'x'.repeat(100_000)
    expect(sha256Hex(big)).toBe(createHash('sha256').update(big).digest('hex'))
  })

  it('is deterministic across repeated calls', () => {
    const input = 'deterministic content hash input'
    expect(sha256Hex(input)).toBe(sha256Hex(input))
    expect(sha256Hex(input)).toBe(sha256Hex(input))
  })
})
