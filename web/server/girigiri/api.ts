import { proxyReady } from '../http'
import { BASE_URL, GIRIGIRI_API_MAX_BYTES, GIRIGIRI_API_TIMEOUT_MS, GirigiriClient, invalid } from '../../shared/girigiri-next'

export { API_URL, BASE_URL, GirigiriError, isGirigiriId, detailPageUrl, sourcePageUrl, parseDetail } from '../../shared/girigiri-next'
export type { GirigiriDetail, GirigiriEpisode, GirigiriSearchHit, GirigiriSource, WeekItem } from '../../shared/girigiri-next'

const USER_AGENT = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36'

async function readBody(response: Response): Promise<string> {
  if (Number(response.headers.get('content-length')) > GIRIGIRI_API_MAX_BYTES) {
    await response.body?.cancel()
    invalid('响应超过大小限制')
  }
  if (!response.body) return ''
  const reader = response.body.getReader(), chunks: Uint8Array[] = []
  let bytes = 0
  try {
    for (;;) {
      const next = await reader.read()
      if (next.done) break
      bytes += next.value.byteLength
      if (bytes > GIRIGIRI_API_MAX_BYTES) { await reader.cancel(); invalid('响应超过大小限制') }
      chunks.push(next.value)
    }
    return Buffer.concat(chunks).toString('utf8')
  } finally { reader.releaseLock() }
}

const client = new GirigiriClient(async (url) => {
  await proxyReady
  const response = await fetch(url, {
    headers: { 'User-Agent': USER_AGENT, Accept: 'application/json', Referer: `${BASE_URL}/` },
    redirect: 'manual', signal: AbortSignal.timeout(GIRIGIRI_API_TIMEOUT_MS),
  })
  return { status: response.status, body: await readBody(response) }
})

export const requestApi = client.requestApi.bind(client)
export const getDetail = client.getDetail.bind(client)
export const searchAll = client.searchAll.bind(client)
export const getWeekday = client.getWeekday.bind(client)
