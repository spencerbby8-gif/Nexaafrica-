import {it,expect} from 'vitest'
import {loadBoard,track,cleanSearch,searchTitle,type Entry} from '@/lib/workspace'
it('keeps multi-filter searches and strips unrelated parameters',()=>{
 const q=cleanSearch('usd=1&verified=1&q=C%2B%2B&fresh=7&employment_type=contract&token=private')
 expect(q).toBe('q=C%2B%2B&employment_type=contract&fresh=7&verified=1&usd=1')
 expect(searchTitle(q)).toContain('C++')
})
it('round trips changes without duplicating jobs',()=>{
 const role:Entry={title:'Analyst',slug:'analyst',company:'Example',stage:'Interested',deadline:'',note:''}
 const next={...role,stage:'Applied' as const,note:'Follow up',deadline:'2027-01-01'}
 const board=track(track(loadBoard(''),role),next)
 expect(loadBoard(JSON.stringify(board)).roles).toEqual([next])
 expect(loadBoard(JSON.stringify({roles:[{...role,slug:'../admin'}],searches:[]})).roles).toEqual([])
 expect(()=>loadBoard('bad')).toThrow()
})
