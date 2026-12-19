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
