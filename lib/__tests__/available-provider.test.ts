import {expect,it} from 'vitest'
import {providerAvailable} from '../ai/available-provider'
it('missing credentials cannot exhaust the attempt window ahead of the only configured provider',()=>{
  const cf={id:'cloudflare',envKey:'CLOUDFLARE_API_TOKEN',enabled:true}
  const missing={id:'other',envKey:'ABSENT',enabled:true}
  const env={CLOUDFLARE_ACCOUNT_ID:'fixture',CLOUDFLARE_API_TOKEN:'fixture',ABSENT:' '}
  expect([...Array(8).fill(missing),cf].filter(p=>providerAvailable(p,env)).slice(0,2)).toEqual([cf])
  expect(providerAvailable(cf,{CLOUDFLARE_API_TOKEN:'fixture'})).toBe(false)
  expect(providerAvailable({...cf,enabled:false},env)).toBe(false)
})
