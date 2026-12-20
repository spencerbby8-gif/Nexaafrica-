export function excerpts(text) {
  return text.split(/[\n.!?]+/).map(s=>s.trim().slice(0,220)).filter(s=>s.length>=10).slice(0,10)
}
export function selectQuote(choices,answer) {
  if(typeof answer!=='string'||!/^\s*[0-9]\s*$/.test(answer)||!choices[Number(answer)]) throw Error('invalid excerpt')
  return choices[Number(answer)]
}
