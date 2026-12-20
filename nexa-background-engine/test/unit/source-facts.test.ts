import {describe,it,expect} from 'vitest'
import {parsePostedDate,parseExpiry,providerContract} from '../../src/ingest/normalize'
import {parseWwrItem} from '../../src/ingest/adapters'

describe('provider fields',()=>{
  it('separates epoch seconds, milliseconds and future deadlines',()=>{
    expect(parsePostedDate(1700000000)).toBe('2023-11-14T22:13:20.000Z')
    expect(parsePostedDate('1700000000000')).toBe(parsePostedDate(1700000000))
    expect(parsePostedDate('2090-01-31')).toBeNull()
    expect(parseExpiry('2090-01-31')).toBe('2090-01-31T00:00:00.000Z')
    expect(providerContract('Full-Time')).toBe('full_time')
    expect(providerContract('')).toBe('unknown')
  })
  it('does not rewrite a regional RSS listing as worldwide',()=>{
    const row=parseWwrItem(`<item><title>Example: Support</title><link>https://weworkremotely.com/remote-jobs/example-support</link><region>USA Only</region><type>Contract</type><expires_at>2027-01-21</expires_at><description>Support our customers with account questions and write documentation to improve the experience.</description></item>`,'sales')
    expect(row?.location).toBe('USA Only')
    expect(row?.employment_type).toBe('contract')
    expect(row?.expires_at).toBe('2027-01-21T00:00:00.000Z')
  })
})
