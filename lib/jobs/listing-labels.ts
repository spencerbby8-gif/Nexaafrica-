// A country mention is a literal listing field, never an eligibility decision.
export function mentionsLocation(row:{country:string;location:string|null},name:string) {
  const target=name.trim().toLowerCase()
  return !!target && [row.country,row.location].some(field=>
    field?.split(/[,;|]/).some(part=>part.trim().toLowerCase()===target))
}

// Expand the feed's sub-thousand shorthand without inferring a pay period.
export function displayRange(raw:string|null){
  return raw?.replace(/\b([A-Z]{3})\s*0\.(\d{1,3})k\b/g,(_,currency:string,digits:string)=>
    `${currency} ${Number(digits.padEnd(3,'0'))}`) || null
}

// RSS stores XML separators. Normalize only the displayed query, never the source ID.
export function applicationLink(source: string | null | undefined, url: string) {
  if (source !== 'weworkremotely' || !url) return url
  const start = url.indexOf('?')
  const hash = url.indexOf('#')
  if (start < 0 || (hash >= 0 && hash < start)) return url
  const end = hash < 0 ? url.length : hash
  return url.slice(0, start) + url.slice(start, end).replace(/&amp;(?=[a-zA-Z0-9_.~-]+=)/g, '&') + url.slice(end)
}
