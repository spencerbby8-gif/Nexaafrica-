import { sha256Hex } from './sha256'
/** Hash the entire canonical source URL, never a truncated common URL prefix. */
export function stableSourceId(source: string, link: string): string {
  const url = new URL(link)
  url.hash = ''
  for (const key of [...url.searchParams.keys()]) if (/^utm_|^(?:ref|source)$/i.test(key)) url.searchParams.delete(key)
  url.searchParams.sort()
  return `${source}:${sha256Hex(url.toString()).slice(0, 32)}`
}
