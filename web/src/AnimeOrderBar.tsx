import { isAnimeOrder, premiere, type AnimeOrder } from '../shared/anime-order'
import type { TrackSort } from './tracks/season'
import './styles/anime-order.css'

const choices = [
  ['date', '首播', '最新', '最早'],
  ['votes', '热度', '最多', '最少'],
  ['score', '评分', '最高', '最低'],
] as const

const trackChoices = [['added', '加入时间', '最新', '最早'], ...choices] as const

type OrderProps =
  | { value: AnimeOrder; onChange: (order: AnimeOrder) => void; onToday?: never }
  | { value: TrackSort; onChange: (order: TrackSort) => void; onToday: () => void }

export function AnimeOrderBar(props: OrderProps): JSX.Element {
  const { value, onToday } = props
  const options = onToday ? trackChoices : choices
  const current = options.find(([key]) => value.startsWith(key))
  function onChange(order: Exclude<TrackSort, 'today'>): void {
    if (props.onToday) props.onChange(order)
    else if (isAnimeOrder(order)) props.onChange(order)
  }
  const ascending = value.endsWith('-asc')
  return <div className="order-tools">
    <div className="anime-order" role="group" aria-label="排序依据">
      {onToday && <button type="button" className={value === 'today' ? 'on' : ''} aria-pressed={value === 'today'} onClick={onToday}>今日优先</button>}
      {options.map(([key, label, desc, asc]) => {
        const active = current?.[0] === key
        const direction = key === 'votes' ? (ascending ? '评分人数从少到多' : '评分人数从多到少') : (ascending ? asc : desc) + '优先'
        return <button key={key} type="button" className={active ? 'on' : ''} aria-pressed={active}
          aria-label={active ? label + '，' + direction : label}
          onClick={() => { if (!active) onChange(key) }}>{label}</button>
      })}
    </div>
    {current && <div className="order-direction" role="group" aria-label={current[1] + '顺序'}>
      <button type="button" aria-pressed={!ascending} onClick={() => onChange(current[0])}>{current[2]}</button>
      <button type="button" aria-pressed={ascending} onClick={() => onChange(`${current[0]}-asc`)}>{current[3]}</button>
    </div>}
  </div>
}

export function orderLabel(order: AnimeOrder, date: string, score: number, votes = 0): string {
  if (order.startsWith('date')) return premiere(date) || '未定档'
  if (order.startsWith('score')) return score > 0 ? `★ ${score.toFixed(1)}` : '暂无评分'
  if (!votes) return '暂无人数'
  return (votes >= 10000 ? (votes / 10000).toFixed(1) + ' 万' : votes) + '人评分'
}
