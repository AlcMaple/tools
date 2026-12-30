import { useLayoutEffect, useRef, useState } from 'react'
import { formatEpisodeTime, type EpisodeTime } from '../../shared/good-episodes'
import { toast } from '../Toast'

function Wheel({ label, count, value, change }: {
  label: string; count: number; value: number; change: (n: number) => void
}) {
  const ref = useRef<HTMLDivElement>(null)
  useLayoutEffect(() => {
    const node = ref.current!
    const step = node.clientHeight / 3
    // 触控板滑动跨过半格时只更新读数，不打断惯性滚动
    if (step && Math.round(node.scrollTop / step) !== value) node.scrollTop = value * step
  }, [value])
  function select(n: number) {
    const node = ref.current!
    node.scrollTop = n * node.clientHeight / 3
    change(n)
  }
  return <div ref={ref} className="ge-wheel" role="spinbutton" tabIndex={0} aria-label={label}
    aria-valuemin={0} aria-valuemax={count - 1} aria-valuenow={value}
    onKeyDown={e => {
      if (e.key !== 'ArrowUp' && e.key !== 'ArrowDown') return
      e.preventDefault()
      select(Math.max(0, Math.min(count - 1, value + (e.key === 'ArrowUp' ? -1 : 1))))
    }}
    onScroll={({ currentTarget: el }) => {
      const n = Math.max(0, Math.min(count - 1, Math.round(el.scrollTop * 3 / el.clientHeight)))
      if (n !== value) change(n)
    }}>
    {Array.from({ length: count }, (_, n) => <button key={n} type="button" tabIndex={-1}
      className={value === n ? 'picked' : ''} onClick={() => select(n)}>{String(n).padStart(2, '0')}</button>)}
  </div>
}

function parseTime(text: string) {
  const raw = text.trim().normalize('NFKC')
  const parts = /^(\d{1,3}):(\d{1,2})$/.exec(raw)
  if (!parts && !/^\d{1,5}$/.test(raw)) return null
  const minutes = Number(parts ? parts[1] : raw.slice(0, -2))
  const seconds = Number(parts ? parts[2] : raw.slice(-2))
  return minutes < 180 && seconds < 60 ? minutes * 60 + seconds : null
}

function Picker({ initial, finish }: { initial: EpisodeTime | null; finish: (value: EpisodeTime | null | undefined) => void }) {
  const [fields, setFields] = useState(() => (initial ?? [0, 0]).map(seconds => ({
    seconds, text: formatEpisodeTime(seconds),
  })))
  const ref = useRef<HTMLDivElement>(null)
  useLayoutEffect(() => { ref.current?.scrollIntoView({ block: 'nearest' }) }, [])
  function edit(i: number, text: string) {
    const seconds = parseTime(text)
    setFields(prev => prev.map((field, k) => k === i ? { text, seconds: seconds ?? field.seconds } : field))
  }
  function submit() {
    const [start, end] = fields.map(field => parseTime(field.text))
    if (start === null || end === null) {
      ref.current?.querySelector<HTMLInputElement>('[aria-invalid="true"]')?.focus()
      return toast('请输入分:秒，分钟 0–179，秒数 0–59', { err: true })
    }
    if (end <= start) return toast('结束时间要晚于开始时间', { err: true })
    finish([start, end])
  }
  return <div className="ge-picker" ref={ref}>
    {['开始', '结束'].map((label, i) => <div key={label}>
      <label className="ge-time-field">{label}
        <input type="text" inputMode="numeric" autoComplete="off" placeholder="00:00"
          aria-label={label + '时间'} value={fields[i].text} aria-invalid={parseTime(fields[i].text) === null}
          onFocus={e => e.currentTarget.select()}
          onChange={e => edit(i, e.currentTarget.value)}
          onBlur={() => {
            const seconds = parseTime(fields[i].text)
            if (seconds !== null) edit(i, formatEpisodeTime(seconds))
          }}
          onKeyDown={e => {
            if (e.key !== 'Enter' || e.nativeEvent.isComposing) return
            e.preventDefault()
            if (!i && parseTime(fields[i].text) !== null) ref.current?.querySelectorAll('input')[1]?.focus()
            else submit()
          }} />
      </label>
      <div className="ge-dials"><span>分</span><span>秒</span>
        {['分', '秒'].map((unit, j) => {
          const seconds = fields[i].seconds
          return <Wheel key={unit} label={label + unit} count={j ? 60 : 180}
            value={j ? seconds % 60 : Math.floor(seconds / 60)}
            change={n => setFields(prev => prev.map((field, k) => {
              if (k !== i) return field
              const next = j ? Math.floor(field.seconds / 60) * 60 + n : n * 60 + field.seconds % 60
              return { seconds: next, text: formatEpisodeTime(next) }
            }))} />
        })}
      </div>
    </div>)}
    <div className="ge-time-actions">
      {initial && <button type="button" className="ge-time-delete" onClick={() => finish(null)}>删除此段</button>}
      <button type="button" onClick={() => finish(undefined)}>取消</button>
      <button type="button" className="ge-time-save" onClick={submit}>保存</button>
    </div>
  </div>
}

export function EpisodeTimes({ times = [], save }: {
  times?: EpisodeTime[]; save: (from: EpisodeTime | null, to: EpisodeTime | null) => boolean
}) {
  const [editing, setEditing] = useState<EpisodeTime | null | undefined>()
  const same = (a: EpisodeTime, b?: EpisodeTime | null) => a[0] === b?.[0] && a[1] === b[1]
  return <div className="ge-times">
    {times.map(time => same(time, editing) ? null : <button type="button" className="ge-time-chip"
      key={time.join('-')} onClick={() => setEditing(time)}>{time.map(formatEpisodeTime).join(' – ')}</button>)}
    {editing !== null && <button type="button" className="ge-time-chip add" onClick={() => setEditing(null)}>＋ 时间段</button>}
    {editing !== undefined && <Picker key={editing?.join('-') ?? 'new'} initial={editing} finish={to => {
      if (to !== undefined && !(to && same(to, editing))) {
        if (to && times.some(t => same(t, to))) return toast('这段时间已经标记过了', { err: true })
        if (!save(editing, to)) return
      }
      setEditing(undefined)
    }} />}
  </div>
}
