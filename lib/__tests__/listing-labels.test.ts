import {expect,it} from 'vitest'
import {mentionsLocation,displayRange} from '@/lib/jobs/listing-labels'
it('separates mentions, substrings and broad regions',()=>{
  const row={location:'Ghana, Nigeria; South Africa',country:'Africa'}
  expect(mentionsLocation(row,'nigeria')).toBe(true)
  expect(mentionsLocation(row,'Niger')).toBe(false)
  expect(mentionsLocation({...row,location:null},'Nigeria')).toBe(false)
})
it('expands sub-thousand display without claiming a pay period',()=>{
  expect(displayRange('USD0.08k - USD0.12k')).toBe('USD 80 - USD 120')
  expect(displayRange(null)).toBeNull()
  expect(displayRange('GBP 55k annually')).toBe('GBP 55k annually')
})
