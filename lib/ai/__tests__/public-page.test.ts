import { expect, it } from 'vitest'
import { publicIPv4, publicPage } from '../public-page'
import { validateApplyUrl } from '../../ingest/validate'

it('rejects private origins before the ATS shortcut or network', async () => {
  for (const host of ['127.1', '2130706433', '[::1]', '169.254.169.254', 'a@jobs.example.org', 'example.org:8443', 'a.internal']) {
    const url = `https://${host}/careers?gh_jid=123456`
    expect(validateApplyUrl(url)).not.toBeNull()
    await expect(publicPage(url)).rejects.toThrow()
  }
  for (const ip of ['10.1.0.1','172.16.2.1','100.64.0.1','192.168.1.1','::1','169.254.1.1','224.0.0.1']) expect(publicIPv4(ip)).toBe(false)
  expect(publicIPv4('93.184.216.34')).toBe(true)
})
