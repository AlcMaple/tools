import { useEffect, useRef, useState } from 'react'
import { formatName, type CoverAction, type CoverDetail, type CoverRow } from '../shared/cover-check'
import { COVER_IMAGE_MAX_BYTES, COVER_IMAGE_TYPES, sniffCoverMime } from '../shared/cover-image'
import { ask } from './ConfirmAction'
import { toast } from './Toast'

export type CoverControls = {
  busy: boolean
  check: () => void
  resolve: (revision: string, action: CoverAction, file?: File) => Promise<void>
}

type Candidate = { file: File; src: string; mime: string }

export function CoverActions({ row, detail, busy, check, resolve }: CoverControls & { row: CoverRow; detail: CoverDetail }) {
  const picker = useRef<HTMLInputElement>(null)
  const [candidate, setCandidate] = useState<Candidate>()
  const [ready, setReady] = useState(false)
  const { review: d } = detail
  const original = formatName(d.actualMime)
  const personal = d.kind === 'personal'
  const shared = d.kind === 'shared'
  const scope = personal ? `${row.name} #${row.uid} 的个人封面` : shared ? '公开条目封面' : '全站封面'
  const title = `${row.title || '未命名条目'} #${row.bid} · ${scope}`
  const replacing = !!(detail.file || d.recordedMime || d.host || detail.source === '外部链接')
  const labels: Record<CoverAction, string> = {
    format: '修正记录',
    adopt: '采纳当前图片',
    upload: row.missing ? '补传图片' : replacing ? '更换图片' : '上传图片',
    import: '转存外链',
    reset: shared ? '移除公开封面' : '恢复默认',
    discard: '清理未引用文件',
    'confirm-removed': '确认已移除',
  }

  useEffect(() => {
    if (candidate) return () => URL.revokeObjectURL(candidate.src)
  }, [candidate])

  async function choose(file: File) {
    if (file.size > COVER_IMAGE_MAX_BYTES) return toast('图片不能超过 4 MB', { err: true })
    try {
      const mime = sniffCoverMime(new Uint8Array(await file.slice(0, 12).arrayBuffer()))
      if (!mime) return toast('请选择 PNG、JPEG、WebP 或 GIF 图片', { err: true })
      if (!picker.current) return
      setReady(false)
      setCandidate({ file, mime, src: URL.createObjectURL(file.slice(0, file.size, mime)) })
    } catch {
      toast('读取图片失败，请重新选择', { err: true })
    }
  }

  async function confirm(action: CoverAction) {
    if (busy) return
    if (action === 'upload' && !candidate) return picker.current?.click()
    const impact = personal ? '只影响这个账号的该条追番' : '将影响所有使用这张封面的人'
    const message: Record<CoverAction, string> = {
      format: `只把记录从 ${formatName(d.recordedMime)} 改为 ${original}，原图不变`,
      adopt: `将当前图片作为${scope}，并按 ${original} 记录格式，之后以它为检查依据`,
      upload: `${impact}${detail.file ? '，旧图将被替换，请先保存需要的原图' : ''}`,
      import: `从 ${d.host} 下载图片并替换外链，下载失败会保留原链接`,
      reset: shared ? '删除公开条目的封面，不影响个人上传的图片'
        : personal ? '删除这条追番的自定义封面，恢复默认显示，不影响其他用户'
          : '删除全站自定义封面，改用目录默认图，无默认图时将显示占位图',
      discard: '将永久删除这份未引用的文件，不会移除追番、作品或正在使用的封面',
      'confirm-removed': '将这次消失记为已确认移除，不会找回旧图或删除追番记录',
    }
    const risky = action === 'reset' || action === 'discard' || (action === 'upload' && replacing)
    const question = action === 'format' ? '将记录修正为 ' + original + '？' : labels[action] + '？'
    if (!await ask(question, title + '\n' + message[action], labels[action], risky)) return
    if (picker.current) await resolve(d.revision, action, action === 'upload' ? candidate?.file : undefined)
  }

  return (
    <div className="cm-actions" role="group" aria-label="处理封面">
      {d.host && <span>来源：{d.host}</span>}
      {d.note && <p>{d.note}</p>}
      <input hidden ref={picker} type="file" accept={COVER_IMAGE_TYPES.join(',')} aria-label="选择封面图片"
        onChange={e => {
          const file = e.currentTarget.files?.[0]
          e.currentTarget.value = ''
          if (file) void choose(file)
        }} />
      {candidate ? (
        <div className="cm-pick">
          <img alt="待上传封面" src={candidate.src} onLoad={() => setReady(true)} onError={() => {
            setCandidate(undefined)
            toast('图片打不开，请换一张', { err: true })
          }} />
          <div>
            <strong>{candidate.file.name}</strong>
            <span>{formatName(candidate.mime)} · {(candidate.file.size / 1024).toFixed(2)} KB</span>
            <div className="cm-buttons">
              <button type="button" disabled={busy} onClick={() => setCandidate(undefined)}>取消</button>
              <button type="button" className="cm-main" disabled={busy || !ready} onClick={() => void confirm('upload')}>
                {labels.upload}
              </button>
            </div>
          </div>
        </div>
      ) : (
        <div className="cm-buttons">
          {d.recheck && <button type="button" disabled={busy} onClick={check}>增量检查</button>}
          {d.actions.map((action, i) => {
            const destructive = action === 'reset' || action === 'discard'
            return <button key={action} type="button" data-action={action} disabled={busy}
              className={destructive ? 'cm-remove' : i === 0 ? 'cm-main' : ''}
              onClick={() => void confirm(action)}>{labels[action]}</button>
          })}
        </div>
      )}
    </div>
  )
}
