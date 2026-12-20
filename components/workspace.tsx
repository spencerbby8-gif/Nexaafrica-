'use client'

import { useState, useSyncExternalStore } from 'react'
import Link from 'next/link'
import { CalendarDays, ListPlus, BookmarkPlus } from 'lucide-react'
import { cleanSearch, loadBoard, searchTitle, stages, track, type Entry, type Board } from '@/lib/workspace'

const key='nexa:workspace:1'
function subscribe(refresh:()=>void){
  window.addEventListener('storage',refresh)
  window.addEventListener(key,refresh)
  return ()=>{window.removeEventListener('storage',refresh);window.removeEventListener(key,refresh)}
}
function read(){try{return localStorage.getItem(key)??''}catch{return null}}
function useBoard(){
  const raw=useSyncExternalStore(subscribe,read,()=>undefined)
  const [failed,fail]=useState(false)
  let board: Board|undefined
  try {if(typeof raw==='string') board=loadBoard(raw)} catch { /* preserve unreadable data */ }
  const update=(change:(b:Board)=>Board)=>{
    try{
      const latest=read()
      if(latest===null) throw Error()
      localStorage.setItem(key,JSON.stringify(change(loadBoard(latest))))
      window.dispatchEvent(new Event(key));fail(false);return true
    }catch{fail(true);return false}
  }
  const message=failed || (!board && raw!==undefined) ? <p role="alert" className="text-sm text-amber-300">Storage unavailable. Check browser permissions or space. Changes were not saved.</p> : null
  return {board,update,message}
}
export function SaveSearch({query}:{query:string}){
  const {board,update,message}=useBoard()
  const search=cleanSearch(query)
  const saved=board?.searches.includes(search)
  return <div>{message}<button className="nx-link" disabled={!board} aria-pressed={!!saved} onClick={()=>update(b=>({...b,searches:saved?b.searches.filter(s=>s!==search):Array.from(new Set([search,...b.searches]))}))}>
    <BookmarkPlus size={16} aria-hidden/>{saved?'Search saved · Remove':'Save search on device'}
  </button></div>
}
export function TrackRole({slug,title,company}:Pick<Entry,'slug'|'title'|'company'>){
  const {board,update,message}=useBoard()
  const exists=board?.roles.some(r=>r.slug===slug)
  return <div>{message}{exists?<Link href={`/workspace#job-${slug}`} className="nx-link">Tracked · Update in workspace →</Link>:
    <button className="nx-link" disabled={!board} onClick={()=>update(b=>b.roles.some(r=>r.slug===slug)?b:track(b,{slug,title,company,stage:'Interested',deadline:'',note:''}))}><ListPlus size={18} aria-hidden/>Track on this device</button>}</div>
}
function Role({role}:{role:Entry}){
  const {update,message}=useBoard()
  const [status,setStatus]=useState('')
  const [confirm,setConfirm]=useState(false)
  return <article id={`job-${role.slug}`} className="space-y-4 rounded-2xl border bg-card p-5">
    <header><p className="text-sm text-muted-foreground">{role.company}</p><Link href={`/role/${encodeURIComponent(role.slug)}`} className="text-lg font-semibold hover:underline">{role.title} ↗</Link></header>
    <form className="grid gap-3 text-sm sm:grid-cols-2" onChange={()=>setStatus('Unsaved changes')} onSubmit={e=>{
      e.preventDefault();const data=new FormData(e.currentTarget)
      const stage=stages.find(s=>s===data.get('stage'))
      if(stage && update(b=>track(b,{...role,stage,deadline:String(data.get('deadline')),note:String(data.get('note'))})))setStatus('Saved on this device')
    }}>
      <label className="grid min-w-0 gap-2">Status<select name="stage" className="nx-field" defaultValue={role.stage}>{stages.map(s=><option key={s}>{s}</option>)}</select></label>
      <label className="grid min-w-0 gap-2"><span className="flex items-center gap-2"><CalendarDays size={16}/>Deadline</span><input type="date" name="deadline" className="nx-field w-full" defaultValue={role.deadline}/></label>
      <label className="grid gap-2 sm:col-span-2">Notes<textarea name="note" className="nx-field py-3" maxLength={2000} defaultValue={role.note}/></label>
      <div className="flex flex-wrap items-center gap-4 sm:col-span-2"><button className="nx-action">Save changes</button><span role="status" className="text-muted-foreground">{status}</span>
      {confirm?<><button type="button" className="text-red-300" onClick={()=>update(b=>({...b,roles:b.roles.filter(r=>r.slug!==role.slug)}))}>Delete role and notes</button><button type="button" onClick={()=>setConfirm(false)}>Cancel</button></>:<button type="button" className="ml-auto py-3" onClick={()=>setConfirm(true)}>Remove</button>}</div>
    </form>{message}
  </article>
}
export function Workspace(){
  const {board,update,message}=useBoard()
  const [filter,setFilter]=useState('')
  if(!board)return message??<p role="status">Loading workspace…</p>
  const roles=board.roles.filter(r=>!filter||r.stage===filter)
  return <div className="mt-8 grid items-start gap-8 lg:grid-cols-[1fr_20rem]">
    <section className="min-w-0 space-y-4"><div className="flex flex-wrap items-center justify-between gap-2"><h2 className="text-xl font-semibold">Applications · {roles.length}</h2>
      <select aria-label="Filter by status" className="nx-field" value={filter} onChange={e=>setFilter(e.target.value)}><option value="">All statuses</option>{stages.map(s=><option key={s}>{s}</option>)}</select></div>
      {!roles.length && <p className="border-t pt-6 text-muted-foreground">{filter?'No roles at this stage.':'Choose “Track on this device” on a role to start a list.'} <Link href="/jobs" className="nx-link">Browse jobs →</Link></p>}
      {roles.map(role=><Role key={role.slug} role={role}/>)}
    </section>
    <aside className="space-y-3"><h2 className="text-xl font-semibold">Saved searches</h2>{message}
      {!board.searches.length && <p className="text-sm text-muted-foreground">Search or filter jobs, then save the results link here. No emails are sent.</p>}
      {board.searches.map(s=><div key={s} className="flex items-center justify-between gap-3 border-b"><Link href={`/jobs?${s}`} className="nx-link break-all">{searchTitle(s)}</Link><button className="py-3 text-xs" aria-label={`Remove ${searchTitle(s)}`} onClick={()=>update(b=>({...b,searches:b.searches.filter(x=>x!==s)}))}>Remove</button></div>)}
      <Link href="/saved" className="nx-link">Account bookmarks →</Link>
    </aside>
  </div>
}
