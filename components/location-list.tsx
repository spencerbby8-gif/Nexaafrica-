'use client'
import { useState } from 'react'

export function LocationList({text}:{text:string}){
  const [term,setTerm]=useState('')
  const locations=text.split(',').map(s=>s.trim()).filter(Boolean)
  if(locations.length<5)return <span>{text || 'Location not stated'}</span>
  const matches=locations.filter(s=>s.toLowerCase().includes(term.toLowerCase().trim()))
  return <details className="min-w-0">
    <summary className="py-2 font-medium text-accent">Search listed locations</summary>
    <input className="nx-field mt-2 w-full" type="search" aria-label="Find a location" placeholder="Enter a country or region" value={term} onChange={e=>setTerm(e.target.value)}/>
    <p role="status" className="mt-2 max-h-36 overflow-auto text-foreground">{matches.length?matches.join(', '):'Not listed in this field.'}</p>
    <p className="mt-2">This searches listing text, not eligibility. Confirm residency, work authorization and time zone with the employer.</p>
  </details>
}
