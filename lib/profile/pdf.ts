import "server-only"

/**
 * Extract text from a PDF buffer using `unpdf` — pure-JS, serverless-friendly.
 *
 * Both the import and the work are wrapped in a timeout so the API route
 * can never hang past Vercel's `maxDuration`. If extraction is slow or fails,
 * we always throw a JSON-friendly Error instead of letting the connection die.
 */
export async function extractPdfText(buffer: Buffer, timeoutMs = 25_000): Promise<string> {
  const data = new Uint8Array(buffer.buffer, buffer.byteOffset, buffer.byteLength)

  const work = (async () => {
    // Lazy import so a build/bundling problem with unpdf can't crash the
    // serverless function at module init.
    const {getDocumentProxy}=await import('unpdf')
    const doc=await getDocumentProxy(data,{isEvalSupported:false,verbosity:0})
    try {
      if(doc.numPages>12) throw Error('Page limit')
      let text=''
      for(let n=1;n<=doc.numPages;n++){
        const page=await doc.getPage(n)
        const {items}=await page.getTextContent()
        let y:number|undefined
        for(const item of items){
          if(!('str' in item))continue
          if(y!==undefined && Math.abs(item.transform[5]-y)>3)text+='\n'
          text+=item.str+(item.hasEOL?'\n':' ')
          y=item.hasEOL?undefined:item.transform[5]
          if(text.length>100000)throw Error('Text limit')
        }
        text+='\n';page.cleanup()
      }
      return cleanText(text)
    } finally {await doc.destroy()}
  })()

  let timer: ReturnType<typeof setTimeout> | null = null
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(
      () => reject(new Error(`PDF extraction timed out after ${timeoutMs}ms`)),
      timeoutMs,
    )
  })

  try {
    return await Promise.race([work, timeout])
  } finally {
    if (timer) clearTimeout(timer)
  }
}

export function cleanText(input: string): string {
  return input
    // eslint-disable-next-line no-control-regex -- NUL bytes are stripped deliberately
    .replace(/\u0000/g, "")
    .replace(/[\u200B-\u200D\uFEFF]/g, "")
    .replace(/\r\n?/g, "\n")
    .replace(/[ \t]+/g, " ")
    .replace(/\n{3,}/g, "\n\n")
    .trim()
}
