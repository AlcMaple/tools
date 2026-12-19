import { Ic } from './SketchIcon'
import { ask } from './ConfirmAction'
import { useEffect, useRef, useState } from 'react'
import { fetchCatalogGenres, saveCatalogGenres, type CatalogGenre } from './api'
import './styles/catalog-discovery.css'

export interface DiscoveryFilters { include: string[]; exclude: string[] }
type Field = 'include' | 'exclude'
const parse = (value: string): string[] => [...new Set(value.split(/[,，、]/).map(tag => tag.trim()).filter(Boolean))]
// 只调整已公开的快捷题材顺序，避免规格、地区标签占满第一屏
const common = ['悬疑', '恋爱', '日常', '搞笑', '奇幻', '科幻', '冒险', '治愈', '战斗', '校园']

export function CatalogDiscovery({ value, genres, onApply }: {
  value: DiscoveryFilters
  genres: string[]
  onApply: (value: DiscoveryFilters) => void
}): JSX.Element {
  const [mode, setMode] = useState<Field>('include')
  const [query, setQuery] = useState('')
  const [error, setError] = useState('')
  const [focused, setFocused] = useState('')
  const rail = useRef<HTMLDivElement>(null)
  const other = mode === 'include' ? 'exclude' : 'include'
  const tags = [...common.filter(t => genres.includes(t)), ...genres.filter(t => !common.includes(t))]
    .filter(t => t.toLowerCase().includes(query.trim().toLowerCase()))
  const tabStop = tags.includes(focused) ? focused : tags[0]
  const apply = (names: string[], toggle = false): void => {
    if (!names.length) return
    const next = toggle && value[mode].includes(names[0])
      ? value[mode].filter(t => t !== names[0])
      : [...new Set([...value[mode], ...names])]
    if (next.length > 5 || next.some(t => t.length > 20)) {
      setError('每组最多 5 个题材，每个不超过 20 字')
      return
    }
    setError('')
    setQuery('')
    onApply({ ...value, [mode]: next, [other]: value[other].filter(t => !names.includes(t)) })
  }
  const move = (direction: number): void => {
    const row = rail.current
    if (row) row.scrollBy({ left: direction * row.clientWidth * .85, behavior: 'smooth' })
  }
  return <section className="catalog-discovery" aria-label="按题材找番">
    <div className="genre-mode" role="group" aria-label="题材条件">
      {(['include', 'exclude'] as const).map(field => <button type="button" key={field}
        aria-pressed={field === mode} onClick={() => { setMode(field); setError('') }}>
        {field === 'include' ? '包含' : '排除'}
      </button>)}
    </div>
    <form className="genre-entry" onSubmit={event => { event.preventDefault(); apply(parse(query)) }}>
      <input value={query} aria-label={mode === 'include' ? '包含题材' : '排除题材'} maxLength={110}
        placeholder="搜题材" onChange={event => {
          setQuery(event.target.value)
          setError('')
          if (rail.current) rail.current.scrollLeft = 0
        }} />
      <button type="submit" disabled={!query.trim()} aria-label="添加题材"><Ic name="plus" cls="ic ic-sm" /></button>
    </form>
    <div className="genre-strip">
      <button type="button" aria-label="上一组题材" onClick={() => move(-1)}><Ic name="chev" cls="ic ic-sm" /></button>
      <div ref={rail} className="catalog-discovery-suggestions" role="toolbar" aria-label="题材" onKeyDown={event => {
        const buttons = Array.from(event.currentTarget.querySelectorAll('button'))
        const index = buttons.findIndex(b => b === event.target)
        if (index < 0) return
        let next: number
        switch (event.key) {
          case 'ArrowLeft': next = Math.max(0, index - 1); break
          case 'ArrowRight': next = Math.min(buttons.length - 1, index + 1); break
          case 'Home': next = 0; break
          case 'End': next = buttons.length - 1; break
          default: return
        }
        event.preventDefault()
        buttons[next].focus()
      }}>
        {tags.map(tag => {
          const state = value.include.includes(tag) ? 'in' : value.exclude.includes(tag) ? 'out' : undefined
          const selected = value[mode].includes(tag)
          return <button type="button" key={tag} data-state={state} aria-pressed={selected}
            tabIndex={tag === tabStop ? 0 : -1} onFocus={() => setFocused(tag)}
            aria-label={(selected ? '取消' : '') + (mode === 'include' ? '包含' : '排除') + tag}
            onClick={() => apply([tag], true)}>{tag}</button>
        })}
        {!tags.length && query.trim() && <button type="button" onClick={() => apply(parse(query))}>
          {mode === 'include' ? '包含' : '排除'}「{query.trim()}」
        </button>}
      </div>
      <button type="button" aria-label="下一组题材" onClick={() => move(1)}><Ic name="chev" cls="ic ic-sm" /></button>
    </div>
    {error && <span className="genre-error" role="alert">{error}</span>}
  </section>
}

export function GenreManager({ onSaved }: { onSaved: () => void }): JSX.Element {
  const [rows, setRows] = useState<CatalogGenre[] | null>(null)
  const [draft, setDraft] = useState<Map<string, boolean>>(new Map())
  const [state, setState] = useState<{ busy: boolean; note: string; err: boolean }>({ busy: false, note: '', err: false })

  useEffect(() => {
    const ctl = new AbortController()
    fetchCatalogGenres(ctl.signal).then(setRows).catch((e: Error) => { if (!ctl.signal.aborted) setState({ busy: false, note: e.message, err: true }) })
    return () => ctl.abort()
  }, [])

  const visible = (row: CatalogGenre): boolean => draft.get(row.tag) ?? row.visible
  const changed = rows ? rows.filter(row => draft.has(row.tag) && draft.get(row.tag) !== row.visible) : []
  const save = async (): Promise<void> => {
    const summary = changed.map(row => (visible(row) ? '显示：' : '隐藏：') + row.tag)
    if (state.busy || !changed.length || !await ask(`调整全站 ${changed.length} 个题材入口？`, summary.join('\n'), '保存题材', false)) return
    setState({ busy: true, note: '', err: false })
    saveCatalogGenres(changed.map(row => ({ tag: row.tag, visible: visible(row) })))
      .then(next => { setRows(next); setDraft(new Map()); setState({ busy: false, note: '已保存', err: false }); onSaved() })
      .catch((e: Error) => setState({ busy: false, note: e.message, err: true }))
  }

  return <div className="genre-manager">
    <div className="genre-manager-bar">
      <span className={`genre-manager-count${state.err ? ' err' : ''}`} aria-live="polite">{state.err ? state.note : rows ? `收录 100 部以上的标签 ${rows.length} 个，显示 ${rows.filter(visible).length} 个` : '读取中…'}</span>
      <button type="button" className="btn btn-sm primary" disabled={state.busy || changed.length === 0} onClick={save}>{state.busy ? '保存中…' : changed.length ? `保存 ${changed.length} 项` : state.note === '已保存' ? '已保存' : '保存'}</button>
    </div>
    {rows && <ul className="genre-manager-list">
      {rows.map(row => <li key={row.tag}>
        <label className={visible(row) ? '' : 'is-hidden'}>
          <input type="checkbox" disabled={state.busy} checked={visible(row)} onChange={event => { setDraft(prev => new Map(prev).set(row.tag, event.target.checked)); setState({ busy: false, note: '', err: false }) }} />
          <span className="genre-manager-tag">{row.tag}</span>
          <span className="genre-manager-num">{row.count.toLocaleString()}</span>
        </label>
      </li>)}
    </ul>}
  </div>
}
