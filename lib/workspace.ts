export const stages = ['Interested', 'Applied', 'Interview', 'Offer', 'Closed'] as const
export type Entry = {slug:string; title:string; company:string; stage:typeof stages[number]; note:string; deadline:string}
export type Board = {roles:Entry[]; searches:string[]}
const fields = ['q','category','employment_type','fresh','verified','usd','remote','africa','country','location','level','annual','sort']
export function cleanSearch(input:string) {
  const params=new URLSearchParams(input)
  const result=new URLSearchParams()
  for(const key of fields){
    const value=params.get(key)?.trim().slice(0,120)
    if(value) result.set(key,value)
  }
  return result.toString()
}
export function searchTitle(query:string) {
  const labels: Record<string,string>={verified:'Nexa Intelligence',usd:'USD',remote:'Remote',africa:'Africa'}
  return Array.from(new URLSearchParams(query),([key,value])=>labels[key] || (key==='fresh'?`Last ${value}d`:value.replaceAll('_',' '))).join(' · ')
}
export function loadBoard(raw:string): Board {
  if(!raw) return {roles:[],searches:[]}
  const data=JSON.parse(raw)
  if(!Array.isArray(data?.roles)||!Array.isArray(data.searches)) throw Error('Invalid workspace')
  return {
    roles:data.roles.filter((r:Entry)=>r && [r.slug,r.title,r.company,r.note,r.deadline].every(v=>typeof v==='string') && stages.includes(r.stage) && /^[a-z0-9_-]+$/i.test(r.slug)),
    searches:data.searches.filter((s:unknown)=>typeof s==='string').map(cleanSearch).filter(Boolean),
  }
}
export function track(board:Board,entry:Entry) {
  return {...board,roles:[entry,...board.roles.filter(r=>r.slug!==entry.slug)]}
}
