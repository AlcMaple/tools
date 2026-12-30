import { useLayoutEffect, useRef, useState } from 'react'
import { formatEpisodeTime, type EpisodeTime } from '../../shared/good-episodes'
import { toast } from '../Toast'

function Wheel({ label, count, value, change }: {
  label: string; count: number; value: number; change: (n: number) => void
}) {
  const ref = useRef<HTMLDivElement>(null)
  useLayoutEffect(() => {
    const node = ref.current!
    node.scrollTop = value * node.clientHeight / 3
  }, [])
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

function Picker({ initial, finish }: { initial: EpisodeTime | null; finish: (value: EpisodeTime | null | undefined) => void }) {
  const [digits, setDigits] = useState(() => (initial ?? [0, 0]).flatMap(n => [Math.floor(n / 60), n % 60]))
  const ref = useRef<HTMLDivElement>(null)
  useLayoutEffect(() => { ref.current?.scrollIntoView({ block: 'nearest' }) }, [])
  const start = digits[0] * 60 + digits[1]
  const end = digits[2] * 60 + digits[3]
  return <div className="ge-picker" ref={ref}>
    {['开始', '结束'].map((label, i) => <div key={label}>
      {label} <output>{formatEpisodeTime(i ? end : start)}</output>
      <div className="ge-dials"><span>分</span><span>秒</span>
        {['分', '秒'].map((unit, j) => {
          const index = i * 2 + j
          return <Wheel key={unit} label={label + unit} count={j ? 60 : 180} value={digits[index]}
            change={n => setDigits(prev => prev.map((old, k) => k === index ? n : old))} />
        })}
      </div>
    </div>)}
    <div className="ge-time-actions">
      {initial && <button type="button" className="ge-time-delete" onClick={() => finish(null)}>删除此段</button>}
      <button type="button" onClick={() => finish(undefined)}>取消</button>
      <button type="button" className="ge-time-save" onClick={() => {
        if (end <= start) return toast('结束时间要晚于开始时间', { err: true })
        finish([start, end])
      }}>保存</button>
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
