import { useEffect, useState } from 'react'
import { ask } from './ConfirmAction'
import { auth, type BgmReview } from './auth'

function WorkInfo({ source, label }: { source: string; label: string }) {
  const w = JSON.parse(source)
  return (
    <div style={{ overflowWrap: 'anywhere', minWidth: 0 }}>
      <strong>
        {label} · {w.name || '原名未知'}
      </strong>
      <div>
        {w.name_cn || '无译名'} · {w.date || '日期未知'} · {w.eps || '未知'} 集
      </div>
      <div className="small muted">别名：{JSON.parse(w.aliases || '[]').join('、') || '无'}</div>
      {w.summary && (
        <details>
          <summary>简介</summary>
          {w.summary}
        </details>
      )}
    </div>
  )
}

export function BgmReviews({ owner, onCount }: { owner: number; onCount: (n: number) => void }) {
  const [rows, setRows] = useState<BgmReview[]>([])
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const [loaded, setLoaded] = useState(false)
  const [attempt, refresh] = useState(0)
  useEffect(() => {
    let active = true
    setLoaded(false)
    void auth
      .bgmReviews()
      .then(({ rows }) => {
        if (!active) return
        setRows(rows)
        onCount(rows.filter((r) => r.decision === 'pending').length)
        setLoaded(true)
      })
      .catch((e) => {
        if (active) setError(e.message)
      })
    return () => {
      active = false
    }
  }, [attempt, owner, onCount])
  async function save(row: BgmReview, decision: BgmReview['decision']) {
    if (busy) return
    if (
      decision === 'different' &&
      !(await ask(
        '确认是两部不同的作品？',
        `原作改用内部编号，追番、进度、封面和播放绑定跟随原作；新作使用 BGM #${row.subject}`,
        '两部都保留',
        false,
      ))
    )
      return
    if (decision === 'same' && !(await ask('确认是同一作品？', '下次同步会用匹配的候选资料更新原作', '确认更新', false)))
      return
    setBusy(true)
    setError('')
    try {
      await auth.bgmDecision(owner, row.id, row.revision, decision)
      refresh((n) => n + 1)
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e))
    } finally {
      setBusy(false)
    }
  }
  const pending = rows.filter((r) => r.decision === 'pending')
  const render = (r: BgmReview) => (
    <details key={r.id} style={{ paddingBlock: 8 }}>
      <summary style={{ cursor: 'pointer', overflowWrap: 'anywhere' }}>
        #{r.subject} · {JSON.parse(r.original).name || '原作'} → {JSON.parse(r.candidate).name || '候选'} ·{' '}
        {r.decision === 'pending'
          ? r.reason
          : r.decision === 'same'
            ? '已确认同一作品'
            : `两部已保留 · 原作内部编号 ${r.archive_id}`}
      </summary>
      <p className="small muted">
        {r.reason} · 首次 {new Date(r.first_seen).toLocaleString()} · 最近 {new Date(r.last_seen).toLocaleString()}
      </p>
      <div style={{ display: 'grid', gap: 12, gridTemplateColumns: 'repeat(auto-fit,minmax(min(100%, 190px),1fr))' }}>
        <WorkInfo label="原作" source={r.original} />
        <WorkInfo label="候选" source={r.candidate} />
      </div>
      <div className="row mt12" style={{ flexWrap: 'wrap' }}>
        {r.decision === 'pending' ? (
          <>
            <button
              type="button"
              className="btn btn-sm"
              disabled={busy || !loaded}
              onClick={() => void save(r, 'different')}
            >
              不同作品，两部都保留
            </button>
            <button type="button" className="btn btn-sm" disabled={busy || !loaded} onClick={() => void save(r, 'same')}>
              确认同一作品
            </button>
          </>
        ) : r.closed ? null : (
          <button type="button" className="btn btn-sm" disabled={busy || !loaded} onClick={() => void save(r, 'pending')}>
            重新核对
          </button>
        )}
      </div>
    </details>
  )
  return (
    <section>
      {error && (
        <div role="alert">
          {error}{' '}
          <button
            type="button"
            className="btn btn-sm"
            onClick={() => {
              setError('')
              refresh((n) => n + 1)
            }}
          >
            重新读取
          </button>
        </div>
      )}
      {loaded && (
        <>
          <p className="small muted">{pending.length ? `身份冲突 · ${pending.length} 条待确认` : '暂无待确认的身份冲突'}</p>
          {pending.map(render)}
          {rows.length > pending.length && (
            <details>
              <summary>已处理（{rows.length - pending.length}）</summary>
              {rows.filter((r) => r.decision !== 'pending').map(render)}
            </details>
          )}
        </>
      )}
    </section>
  )
}
