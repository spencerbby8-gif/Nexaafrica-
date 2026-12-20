import test from 'node:test'
import assert from 'node:assert/strict'
import {excerpts,selectQuote} from './evidence.mjs'
test('only return exact source text, never generated allegations',()=>{
  const sample='Remote work allowed. Must reside in Nairobi.'
  const parts=excerpts(sample)
  assert.equal(selectQuote(parts,' 1 '),'Must reside in Nairobi')
  assert.equal(selectQuote(parts,1),'Must reside in Nairobi')
  for(const bad of ['2','0 and 1','verified','',null,1.5,NaN]) assert.throws(()=>selectQuote(parts,bad))
  assert.equal(excerpts(sample.repeat(40)).length,10)
})
