export function excerpts(text) {
  return text.split(/[\n.!?]+/).map(s=>s.trim().slice(0,220)).filter(s=>s.length>=10).slice(0,10)
}
export function selectQuote(choices,answer) {
  const index=typeof answer==='number'&&Number.isInteger(answer)?answer:typeof answer==='string'&&/^\s*[0-9]\s*$/.test(answer)?Number(answer):-1
  if(!choices[index]) throw Error('invalid excerpt')
  return choices[index]
}
