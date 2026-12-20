import { describe, expect, it } from 'vitest';
import { validate } from '../../src/workflows/investigate';
describe('private report envelope',()=>{
  const facts: [number,string][]=[[1,'a'],[2,'b']];
  const line=['A private finding.',[1]];
  it('accepts parsed and serialized pairs',()=>{
    const rows=[line,['A second observation.',[1,2]]];
    expect(validate(JSON.stringify(rows),facts)).toEqual(validate(rows,facts));
  });
  it('requires known sources for every claim',()=>{
    for(const bad of [[],[0],['1'],[3],[1,3]]) expect(()=>validate([line,['Unsupported.',bad]],facts)).toThrow();
    expect(()=>validate([line,['https://example.org',[1]]],facts)).toThrow();
  });
});
