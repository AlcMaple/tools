import { load } from 'cheerio/slim'
import { proxyReady } from '../http'
import { noteBgmRequest } from './bgm-health'

export async function checkPublicSubjectPage(id: number): Promise<{ missing: boolean; warning: string }> {
  const url = `https://bgm.tv/subject/${id}`
  let status: number | null = null
  try {
    await proxyReady
    const response = await fetch(url, {
      headers: { 'User-Agent': 'MapleTools-Web/0.1 (https://github.com/AlcMaple/tools)', Accept: 'text/html' },
      redirect: 'manual', signal: AbortSignal.timeout(10_000),
    })
    status = response.status
    if (![200, 404, 410].includes(status) || !response.headers.get('content-type')?.includes('text/html')) {
      await response.body?.cancel()
      throw new Error(`HTTP ${status}`)
    }
    const $ = load(await response.text())
    if (status === 200 && $('h1.nameSingle a').length) return { missing: false, warning: '' }
    // 公开页对部分条目返回带错误正文的 200；状态码、成人标签和 API 的匿名 404 都不能单独证明网页缺失
    const notice = $('#colunmNotice .message')
    if (notice.find('h2').text().trim() === '呜咕，出错了' && notice.find('p.text').text().trim() === '数据库中没有查询您所指定的条目') {
      return { missing: true, warning: '' }
    }
    throw new Error('未识别到条目或缺失提示')
  } catch (error) {
    console.warn(`[catalog] Bangumi 条目 ${id} 公开页核验失败`, error)
    const reason = error instanceof Error ? error.name === 'TimeoutError' ? '请求超时' : error.message : '请求失败'
    return { missing: false, warning: `Bangumi 公开页核验失败（${reason}），详情沿用离线集数` }
  } finally {
    noteBgmRequest(url, status)
  }
}
