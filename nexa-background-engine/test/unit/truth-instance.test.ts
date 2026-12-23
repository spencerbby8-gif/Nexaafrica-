import {expect,it} from 'vitest'
import {requireTruthInstance,truthInstance} from '../../src/lib/truth-instance'
const run='0a8ee0a8-39ef-4a35-91dd-1e6e86ba861e'
for(const slot of [undefined,1]) it(`rejects generated IDs before reserving a truth call: ${slot}`,()=>{
  expect(()=>requireTruthInstance('cf_'+'a'.repeat(64),run,slot)).toThrow('instance_id')
  const id=truthInstance(run,slot)
  expect(()=>requireTruthInstance(id,run,slot)).not.toThrow()
  expect(()=>requireTruthInstance('verify2-'+id,run,slot)).toThrow()
  expect(()=>requireTruthInstance('verify2-'+id,run,slot,true)).not.toThrow()
})
it('rejects malformed slots and cross-run replay',()=>{
  for(const slot of [0,21,1.5]) expect(()=>truthInstance(run,slot)).toThrow()
  expect(()=>requireTruthInstance(truthInstance(run,1),run,2)).toThrow()
})
