import { resolve4 } from 'node:dns/promises'
import { request } from 'node:https'
import { isIP } from 'node:net'

export function publicIPv4(ip: string): boolean {
  if (isIP(ip) !== 4) return false
  const [a,b,c] = ip.split('.').map(Number)
  return !(a === 0 || a === 10 || a === 127 || a >= 224 ||
    (a === 100 && b >= 64 && b <= 127) || (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b <= 31) || (a === 192 && (b === 168 || b === 0 || (b === 88 && c === 99))) ||
    (a === 198 && (b === 18 || b === 19 || (b === 51 && c === 100))) || (a === 203 && b === 0 && c === 113))
}

/** Untrusted job evidence only. Connect to the checked address, retaining TLS SNI and Host. */
export async function publicPage(raw: string, init: RequestInit = {}): Promise<Response> {
  const url = new URL(raw)
  const host = url.hostname
  if (url.protocol !== 'https:' || url.username || url.password || url.port ||
      !host.includes('.') || isIP(host) || host.includes(':') || /(?:^|\.)(localhost|internal|local)\.?$/i.test(host)) {
    throw new Error('Invalid evidence origin')
  }
  const addresses = await resolve4(host)
  if (!addresses.length || !addresses.every(publicIPv4)) throw new Error('Non-public evidence destination')
  const signal = init.signal ?? AbortSignal.timeout(8000)
  signal.throwIfAborted()
  return new Promise((resolve, reject) => {
    const req = request({ hostname: addresses[0], servername: host, path: url.pathname + url.search,
      method: 'GET', agent: false, signal, headers: { host, 'user-agent': 'NexaBot/2.0', accept: 'text/html' } }, res => {
      const status = res.statusCode ?? 502
      if (status >= 300 && status < 400) { res.destroy(); reject(new Error('Evidence redirect refused')); return }
      const chunks: Buffer[] = []
      let size = 0
      res.on('error', reject)
      res.on('data', (chunk: Buffer) => {
        size += chunk.length
        if (size > 2_000_000) { res.destroy(new Error('Evidence too large')); return }
        chunks.push(chunk)
      })
      res.on('end', () => resolve(new Response(status === 204 || status === 205 ? null : Buffer.concat(chunks).toString('utf8'), { status })))
    })
    req.on('error', reject)
    req.end()
  })
}
