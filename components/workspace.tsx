'use client'

import { useEffect, useState, useRef } from 'react'
import { createClient } from '@/lib/supabase/client'
import Link from 'next/link'
import { CalendarDays, ListPlus, BookmarkPlus } from 'lucide-react'
import { cleanSearch, loadBoard, searchTitle, stages, track, type Entry, type Board } from '@/lib/workspace'

const key='nexa:workspace:1'
type Snapshot = {owner:string|null; revision:number; board:Board}
type Change = (b:Board)=>Board
function useBoard(){
  const [snapshot,set]=useState<Snapshot>()
  const [error,fail]=useState('')
  const current=useRef<Snapshot|undefined>(undefined)
  const pending=useRef(false)
  useEffect(()=>{
    const client=createClient()
    let seq=0
    let live=true
    const load=async(owner:string|null)=>{
      const id=++seq
      current.current=undefined;set(undefined);fail('')
      try {
        let next:Snapshot
        if(owner){
          const {data,error}=await client.from('applicant_boards').select('board,revision').eq('owner_id',owner).maybeSingle()
          if(error)throw error
          next={owner,revision:data?.revision??0,board:loadBoard(data?JSON.stringify(data.board):'')}
        }else next={owner,revision:0,board:loadBoard(localStorage.getItem(key)??'')}
        if(live && id===seq){current.current=next;set(next)}
      }catch{if(live && id===seq)fail('Workspace unavailable. Reload to retry.')}
    }
    const {data}=client.auth.onAuthStateChange((event,session)=>{
      if(event==='INITIAL_SESSION'||event==='SIGNED_OUT'||(session?.user.id && current.current?.owner!==session.user.id)){
        queueMicrotask(()=>{if(live)void load(session?.user.id??null)})
      }
    })
    const refresh=(e:StorageEvent)=>{if(e.key===key && current.current?.owner===null)void load(null)}
    window.addEventListener('storage',refresh)
    return ()=>{live=false;data.subscription.unsubscribe();window.removeEventListener('storage',refresh)}
  },[])
  const update=async(change:Change)=>{
    const base=current.current
    if(!base || pending.current)return false
    pending.current=true
    try{
      const {owner,revision}=base
      const board=change(owner?base.board:loadBoard(localStorage.getItem(key)??''))
      if(owner){
        const table=createClient().from('applicant_boards')
        const write=revision?table.update({board,revision:revision+1}).eq('owner_id',owner).eq('revision',revision):table.insert({board,owner_id:owner})
        const {data,error}=await write.select('revision').single()
        if(error||data?.revision!==revision+1)throw Error()
      }else localStorage.setItem(key,JSON.stringify(board))
      if(current.current!==base)return false
      current.current={owner,revision:revision+1,board};set(current.current);fail('');return true
    }catch{if(current.current===base)fail('Save not confirmed. Copy your changes and reload before retrying.');return false}
    finally{pending.current=false}
  }
  const message=error?<p role="alert" className="text-sm text-amber-300">{error}</p>:null
  return {board:snapshot?.board,owner:snapshot?.owner,update,message}
}
export function SaveSearch({query}:{query:string}){
  const {board,owner,update,message}=useBoard()
  const search=cleanSearch(query)
  const saved=board?.searches.includes(search)
  return <div>{message}<button className="nx-link" disabled={!board} aria-pressed={!!saved} onClick={()=>update(b=>({...b,searches:saved?b.searches.filter(s=>s!==search):Array.from(new Set([search,...b.searches]))}))}>
    <BookmarkPlus size={16} aria-hidden/>{saved?'Search saved · Remove':owner?'Save search':'Save search on device'}
  </button></div>
}
export function TrackRole({slug,title,company}:Pick<Entry,'slug'|'title'|'company'>){
  const {board,owner,update,message}=useBoard()
  const exists=board?.roles.some(r=>r.slug===slug)
  return <div>{message}{exists?<Link href={`/workspace#job-${slug}`} className="nx-link">Tracked · Update in workspace →</Link>:
    <button className="nx-link" disabled={!board} onClick={()=>update(b=>b.roles.some(r=>r.slug===slug)?b:track(b,{slug,title,company,stage:'Interested',deadline:'',note:''}))}><ListPlus size={18} aria-hidden/>{owner?'Track in workspace':'Track on this device'}</button>}</div>
}
function Role({role,update}:{role:Entry;update:(change:Change)=>Promise<boolean>}){
  const [status,setStatus]=useState('')
  const [confirm,setConfirm]=useState(false)
  return <article id={`job-${role.slug}`} className="space-y-4 rounded-2xl border bg-card p-5">
    <header><p className="text-sm text-muted-foreground">{role.company}</p><Link href={`/role/${encodeURIComponent(role.slug)}`} className="text-lg font-semibold hover:underline">{role.title} ↗</Link></header>
    <form className="grid gap-3 text-sm sm:grid-cols-2" onChange={()=>setStatus('Unsaved changes')} onSubmit={async e=>{
      e.preventDefault();const data=new FormData(e.currentTarget)
      const stage=stages.find(s=>s===data.get('stage'))
      if(stage && await update(b=>track(b,{...role,stage,deadline:String(data.get('deadline')),note:String(data.get('note'))})))setStatus('Saved')
    }}>
      <label className="grid min-w-0 gap-2">Status<select name="stage" className="nx-field" defaultValue={role.stage}>{stages.map(s=><option key={s}>{s}</option>)}</select></label>
      <label className="grid min-w-0 gap-2"><span className="flex items-center gap-2"><CalendarDays size={16}/>Deadline</span><input type="date" name="deadline" className="nx-field w-full" defaultValue={role.deadline}/></label>
      <label className="grid gap-2 sm:col-span-2">Notes<textarea name="note" className="nx-field py-3" maxLength={2000} defaultValue={role.note}/></label>
      <div className="flex flex-wrap items-center gap-4 sm:col-span-2"><button className="nx-action">Save changes</button><span role="status" className="text-muted-foreground">{status}</span>
      {confirm?<><button type="button" className="text-red-300" onClick={()=>update(b=>({...b,roles:b.roles.filter(r=>r.slug!==role.slug)}))}>Delete role and notes</button><button type="button" onClick={()=>setConfirm(false)}>Cancel</button></>:<button type="button" className="ml-auto py-3" onClick={()=>setConfirm(true)}>Remove</button>}</div>
    </form>
  </article>
}
export function Workspace(){
  const {board,owner,update,message}=useBoard()
  const [filter,setFilter]=useState('')
  if(!board)return message??<p role="status">Loading workspace…</p>
  const roles=board.roles.filter(r=>!filter||r.stage===filter)
  return <div className="mt-8 grid items-start gap-8 lg:grid-cols-[1fr_20rem]">
    <section className="min-w-0 space-y-4">{message}<p className="text-sm text-muted-foreground">{owner?'Private to your account.':'Guest mode: anyone using this browser can read entries. Clearing browser data removes them.'}</p><div className="flex flex-wrap items-center justify-between gap-2"><h2 className="text-xl font-semibold">Applications · {roles.length}</h2>
      <select aria-label="Filter by status" className="nx-field" value={filter} onChange={e=>setFilter(e.target.value)}><option value="">All statuses</option>{stages.map(s=><option key={s}>{s}</option>)}</select></div>
      {!roles.length && <p className="border-t pt-6 text-muted-foreground">{filter?'No roles at this stage.':'Choose Track on a role to start a list.'} <Link href="/jobs" className="nx-link">Browse jobs →</Link></p>}
      {roles.map(role=><Role key={`${owner}:${role.slug}`} role={role} update={update}/>)}
    </section>
    <aside className="space-y-3"><h2 className="text-xl font-semibold">Saved searches</h2>
      {!board.searches.length && <p className="text-sm text-muted-foreground">Search or filter jobs, then save the results link here. No emails are sent.</p>}
      {board.searches.map(s=><div key={s} className="flex items-center justify-between gap-3 border-b"><Link href={`/jobs?${s}`} className="nx-link break-all">{searchTitle(s)}</Link><button className="py-3 text-xs" aria-label={`Remove ${searchTitle(s)}`} onClick={()=>update(b=>({...b,searches:b.searches.filter(x=>x!==s)}))}>Remove</button></div>)}
      <Link href="/saved" className="nx-link">Account bookmarks →</Link>
    </aside>
  </div>
}
