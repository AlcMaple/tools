import { useState } from 'react'
import { animeTrackStore } from '../stores/animeTrackStore'
import { recommendationStore } from '../stores/recommendationStore'
import { buildAnimeReportHtml } from '../utils/animeReport'
import { reportError } from '../utils/reportError'

export function AnimeReportButton(): JSX.Element {
  const [sending, setSending] = useState(false)
  const [message, setMessage] = useState('')
  const send = async (): Promise<void> => {
    setSending(true)
    setMessage('')
    try {
      const html = buildAnimeReportHtml({ tracks: animeTrackStore.list(), recommendations: recommendationStore.list() })
      const result = await window.mailApi.sendAnimeReport(html)
      setMessage(result.sent ? '报告已发送'
        : result.reason === 'disabled' ? '请先到设置开启邮件功能'
        : result.reason === 'incomplete-config' ? '请先到设置填邮箱与授权码'
        : result.reason || '发送失败')
    } catch (error) {
      reportError('anime-report', error)
      setMessage('追番报告发送失败')
    } finally {
      setSending(false)
      window.setTimeout(() => setMessage(''), 4000)
    }
  }
  return (
    <div className="relative">
      <button type="button" onClick={() => void send()} disabled={sending} aria-label="发送追番报告" title="发送追番报告"
        className="rounded-md border border-outline-variant/25 px-2 py-1 text-on-surface-variant focus-visible:outline focus-visible:outline-2 focus-visible:outline-primary active:opacity-70 disabled:opacity-40">
        <span className="material-symbols-outlined text-sm" aria-hidden="true">{sending ? 'progress_activity' : 'mail'}</span>
      </button>
      {message && <span role="status" className="absolute right-0 top-full z-10 mt-1 w-max max-w-[80vw] rounded bg-surface-container-high px-2 py-1 text-xs">{message}</span>}
    </div>
  )
}
