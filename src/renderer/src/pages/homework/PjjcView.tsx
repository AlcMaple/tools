import { useEffect, useImperativeHandle, useState, forwardRef } from 'react'
import {
  PjjcAttack, PjjcGroup,
  Highlight, ModalShell, ModalInput,
  NoteChip, NoteChipList, NoteTagInput, useNoteTagState, copyTeamText, notesEqual,
  createTeamPasteHandler,
  matchesPjjc, formatHomeworkDay, cleanCharName,
  GroupMoreMenu,
} from './shared'
import { useIsPhone } from '../../hooks/useMediaQuery'

export interface PjjcViewHandle {
  openAdd: () => void
}

const SLOT_LABELS = ['防 1', '防 2', '防 3'] as const
const ATK_LABELS = ['进 1', '进 2', '进 3'] as const

function parseLine(s: string): string[] {
  return s.split('、').map(p => cleanCharName(p)).filter(Boolean)
}

function joinTeam(arr: string[]): string {
  return arr.join('、')
}

function copyDefensesText(g: PjjcGroup): string {
  const notes = g.notes ?? []
  return g.defenses.map((d, i) => `${SLOT_LABELS[i]}：${joinTeam(d)}`).join('\n')
    + (notes.length ? `\n备注：${notes.join(' / ')}` : '')
}

function parseDefensesPaste(text: string): { teams: [string, string, string]; notes: string[] } | null {
  const teams: string[] = []
  let notes: string[] = []
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim()
    if (!line) continue
    const m = line.match(/^防\s*([123])\s*[：:]\s*(.+)$/)
    if (m) {
      if (teams[Number(m[1]) - 1] !== undefined) return null
      teams[Number(m[1]) - 1] = m[2].trim()
      continue
    }
    const n = line.match(/^备注\s*[：:]\s*(.+)$/)
    if (!n) return null
    notes = n[1].split(/\s*\/\s*/).map(x => x.trim()).filter(Boolean)
  }
  if (teams.length !== 3 || teams.some(t => !t)) return null
  return { teams: teams as [string, string, string], notes }
}

function createDefensesPasteHandler(opts: {
  setTeams: (t: [string, string, string]) => void
  setNotes: (n: string[]) => void
  currentNotes: string[]
  fallback: (e: React.ClipboardEvent<HTMLInputElement>) => void
}): (e: React.ClipboardEvent<HTMLInputElement>) => void {
  return (e) => {
    const parsed = parseDefensesPaste(e.clipboardData.getData('text'))
    if (!parsed) return opts.fallback(e)
    e.preventDefault()
    opts.setTeams(parsed.teams)
    const merged = [...opts.currentNotes]
    for (const n of parsed.notes) if (!merged.includes(n)) merged.push(n)
    opts.setNotes(merged)
  }
}

function defKey(defenses: string[][]): string {
  return defenses.map(d => d.join('、')).join('|')
}

// ── Add modal ──────────────────────────────────────────────────────────────
function AddPjjcModal({
  onClose, onSave,
}: {
  onClose: () => void
  onSave: (defenses: string[][], notes: string[]) => void
}): JSX.Element {
  const [defenseInputs, setDefenseInputs] = useState<[string, string, string]>(['', '', ''])
  const noteState = useNoteTagState([])
  const defenses = defenseInputs.map(parseLine) as string[][]
  const canSave = defenses.every(d => d.length > 0)

  const updateDefense = (idx: 0 | 1 | 2, v: string) => {
    setDefenseInputs(prev => {
      const next: [string, string, string] = [...prev] as [string, string, string]
      next[idx] = v
      return next
    })
  }

  return (
    <ModalShell onBackdrop={onClose}>
      <div className="flex items-center gap-4 px-7 pt-6 pb-5 border-b border-outline-variant/10">
        <div className="w-11 h-11 rounded-xl bg-primary/15 border border-primary/25 flex items-center justify-center flex-shrink-0">
          <span className="material-symbols-outlined text-primary text-[22px]" style={{ fontVariationSettings: "'FILL' 1" }}>swap_horiz</span>
        </div>
        <div>
          <h3 className="text-base font-black tracking-tight">新增三防阵容</h3>
          <p className="text-[11px] text-on-surface-variant/60 mt-0.5 font-label">同时记录三个防守方，进攻作业稍后用 + 添加</p>
        </div>
      </div>

      <div className="px-7 py-5 space-y-3">
        <div className="rounded-xl border border-primary/20 bg-primary/[0.04] px-4 pt-3 pb-4">
          <div className="flex items-center gap-2 mb-2.5">
            <span className="material-symbols-outlined text-primary text-[15px]" style={{ fontVariationSettings: "'FILL' 1" }}>shield</span>
            <span className="font-label text-[10px] uppercase tracking-widest text-primary/80">防守方 · 三方一组</span>
          </div>
          <div className="space-y-2">
            {SLOT_LABELS.map((label, i) => (
              <div key={i} className="flex items-center gap-2">
                <span className="font-label text-[10px] uppercase tracking-widest text-primary/70 w-10 flex-shrink-0">{label}</span>
                <ModalInput
                  placeholder={`例：涅比亚、ams、春剑、水m、布丁`}
                  value={defenseInputs[i]}
                  onChange={e => updateDefense(i as 0 | 1 | 2, e.target.value)}
                  onPaste={createDefensesPasteHandler({
                    setTeams: setDefenseInputs,
                    setNotes: noteState.setNotes,
                    currentNotes: noteState.notes,
                    fallback: createTeamPasteHandler({
                      setTeam: (v) => updateDefense(i as 0 | 1 | 2, v),
                      setNotes: noteState.setNotes,
                      currentNotes: noteState.notes,
                    }),
                  })}
                  autoFocus={i === 0}
                />
              </div>
            ))}
          </div>
          <p className="mt-1.5 font-label text-[10px] text-on-surface-variant/40">每行用顿号 、 分隔，最多 5 名角色</p>
        </div>

        <div>
          <label className="flex items-center gap-1.5 font-label text-[10px] uppercase tracking-widest text-on-surface-variant/40 mb-1.5">
            <span className="material-symbols-outlined text-[13px]">edit_note</span>
            防守方备注（可选，可多条）
          </label>
          <NoteTagInput
            notes={noteState.notes}
            onNotesChange={noteState.setNotes}
            draft={noteState.draft}
            onDraftChange={noteState.setDraft}
            placeholder="如：缺克制、需要特定速度 — 回车添加新备注"
          />
          <p className="mt-1.5 font-label text-[10px] text-on-surface-variant/40">回车提交一条；点 ✕ 移除</p>
        </div>
      </div>

      <div className="px-7 py-4 bg-surface-container/60 border-t border-outline-variant/10 rounded-b-xl flex items-center gap-3">
        <button onClick={onClose} className="flex-1 py-3 rounded-xl border border-outline-variant/20 text-sm font-label text-on-surface-variant hover:bg-surface-container-high transition-colors">
          取消
        </button>
        <button
          onClick={() => onSave(defenses, noteState.finalNotes())}
          disabled={!canSave}
          className="flex-1 py-3 rounded-xl border border-primary/40 bg-primary/10 text-sm font-bold text-primary hover:bg-primary/20 transition-colors flex items-center justify-center gap-2 disabled:opacity-40 disabled:cursor-not-allowed"
        >
          保存
        </button>
      </div>
    </ModalShell>
  )
}

// ── Edit defense modal — edits all 3 defenses + group notes ───────────────
function EditDefensesModal({
  group, onClose, onSave,
}: {
  group: PjjcGroup
  onClose: () => void
  onSave: (defenses: string[][], notes: string[]) => void
}): JSX.Element {
  const [inputs, setInputs] = useState<[string, string, string]>([
    joinTeam(group.defenses[0] ?? []),
    joinTeam(group.defenses[1] ?? []),
    joinTeam(group.defenses[2] ?? []),
  ])
  const noteState = useNoteTagState(group.notes ?? [])
  const next = inputs.map(parseLine) as string[][]
  const defenseChanged = JSON.stringify(next) !== JSON.stringify(group.defenses)
  const allFilled = next.every(d => d.length > 0)
  const finalNotes = noteState.finalNotes()
  const notesChanged = !notesEqual(finalNotes, group.notes ?? [])
  const canSave = allFilled && (defenseChanged || notesChanged)

  const update = (idx: 0 | 1 | 2, v: string) => {
    setInputs(prev => {
      const out: [string, string, string] = [...prev] as [string, string, string]
      out[idx] = v
      return out
    })
  }

  return (
    <ModalShell onBackdrop={onClose}>
      <div className="p-7 pb-5">
        <div className="flex items-start gap-4 mb-6">
          <div className="w-12 h-12 rounded-xl bg-primary/15 border border-primary/30 flex items-center justify-center flex-shrink-0">
            <span className="material-symbols-outlined text-primary text-[24px]" style={{ fontVariationSettings: "'FILL' 1" }}>shield</span>
          </div>
          <div className="flex-1 min-w-0">
            <h3 className="text-lg font-black tracking-tight mb-1">编辑三防阵容</h3>
            <p className="text-xs text-on-surface-variant/70">同步更新本组的三个防守阵容与防守方备注；进攻方不受影响。</p>
          </div>
        </div>

        <div className="bg-surface-container rounded-lg p-5 space-y-3 border border-outline-variant/15">
          {SLOT_LABELS.map((label, i) => (
            <div key={i}>
              <label className="flex items-center gap-2 font-label text-[10px] uppercase tracking-widest text-primary/80 mb-1.5">
                <span className="w-1.5 h-1.5 rounded-full bg-primary inline-block flex-shrink-0" />
                {label}
              </label>
              <ModalInput
                value={inputs[i]}
                onChange={e => update(i as 0 | 1 | 2, e.target.value)}
                onPaste={createDefensesPasteHandler({
                  setTeams: setInputs,
                  setNotes: noteState.setNotes,
                  currentNotes: noteState.notes,
                  fallback: createTeamPasteHandler({
                    setTeam: (v) => update(i as 0 | 1 | 2, v),
                    setNotes: noteState.setNotes,
                    currentNotes: noteState.notes,
                  }),
                })}
                autoFocus={i === 0}
              />
            </div>
          ))}
          <p className="font-label text-[10px] text-on-surface-variant/40">每行用顿号 、 分隔，最多 5 名角色</p>
          <div>
            <label className="flex items-center gap-2 font-label text-[10px] uppercase tracking-widest text-on-surface-variant/50 mb-1.5">
              <span className="w-1.5 h-1.5 rounded-full bg-outline inline-block flex-shrink-0" />
              防守方备注（可选，可多条）
            </label>
            <NoteTagInput
              notes={noteState.notes}
              onNotesChange={noteState.setNotes}
              draft={noteState.draft}
              onDraftChange={noteState.setDraft}
              placeholder="回车添加新备注"
            />
          </div>
        </div>
      </div>
      <div className="px-7 py-4 bg-surface-container/60 border-t border-outline-variant/10 rounded-b-xl flex items-center gap-3">
        <button onClick={onClose} className="flex-1 py-3 rounded-xl border border-outline-variant/20 text-sm font-label text-on-surface-variant hover:bg-surface-container-high transition-colors">
          取消
        </button>
        <button
          onClick={() => onSave(next, noteState.finalNotes())}
          disabled={!canSave}
          className="flex-1 py-3 rounded-xl border border-primary/40 bg-primary/10 text-sm font-bold text-primary hover:bg-primary/20 transition-colors flex items-center justify-center gap-2 disabled:opacity-40 disabled:cursor-not-allowed"
        >
          保存修改
        </button>
      </div>
    </ModalShell>
  )
}

// ── Edit attack modal — edits all 3 attacks of a row ──────────────────────
function EditAttackModal({
  atk, group, onClose, onSave,
}: {
  atk: PjjcAttack
  /** 所属换防组 —— 顶部上下文显示这套进攻对应的三个防守方,而不是只给三条光秃秃的输入框。 */
  group: PjjcGroup
  onClose: () => void
  onSave: (teams: string[][], notes: string[]) => void
}): JSX.Element {
  const [inputs, setInputs] = useState<[string, string, string]>([
    joinTeam(atk.teams[0] ?? []),
    joinTeam(atk.teams[1] ?? []),
    joinTeam(atk.teams[2] ?? []),
  ])
  const noteState = useNoteTagState(atk.notes)
  const next = inputs.map(parseLine) as string[][]
  const teamsChanged = JSON.stringify(next) !== JSON.stringify(atk.teams)
  const finalNotes = noteState.finalNotes()
  const notesChanged = !notesEqual(finalNotes, atk.notes)
  const canSave = (teamsChanged || notesChanged)

  const update = (idx: 0 | 1 | 2, v: string) => {
    setInputs(prev => {
      const out: [string, string, string] = [...prev] as [string, string, string]
      out[idx] = v
      return out
    })
  }

  return (
    <ModalShell onBackdrop={onClose}>
      <div className="p-7 pb-5">
        <div className="flex items-start gap-4 mb-6">
          <div className="w-12 h-12 rounded-xl bg-secondary/15 border border-secondary/30 flex items-center justify-center flex-shrink-0">
            <span className="material-symbols-outlined text-secondary text-[24px]" style={{ fontVariationSettings: "'FILL' 1" }}>swords</span>
          </div>
          <div className="flex-1 min-w-0">
            <h3 className="text-lg font-black tracking-tight mb-1">编辑三方进攻</h3>
            <p className="text-xs text-on-surface-variant/70">分别修改对应每一防守方的进攻阵容或备注。</p>
          </div>
        </div>

        <div className="bg-surface-container rounded-lg p-5 space-y-3 border border-outline-variant/15">
          <div className="pb-3 border-b border-outline-variant/15">
            <p className="font-label text-[9px] uppercase tracking-widest text-on-surface-variant/50 mb-1.5">防守方</p>
            <div className="space-y-0.5">
              {group.defenses.map((d, i) => (
                <p key={i} className="text-sm text-on-surface-variant/70 font-mono">防 {i + 1}：{joinTeam(d)}</p>
              ))}
            </div>
            {(group.notes ?? []).length > 0 && (
              <div className="flex flex-wrap items-center gap-1.5 mt-2">
                {(group.notes ?? []).map((n, i) => <NoteChip key={i} text={n} />)}
              </div>
            )}
          </div>
          {ATK_LABELS.map((label, i) => (
            <div key={i}>
              <label className="flex items-center gap-2 font-label text-[10px] uppercase tracking-widest text-secondary/80 mb-1.5">
                <span className="w-1.5 h-1.5 rounded-full bg-secondary inline-block flex-shrink-0" />
                {label}
              </label>
              <ModalInput
                value={inputs[i]}
                onChange={e => update(i as 0 | 1 | 2, e.target.value)}
                onPaste={createTeamPasteHandler({
                  setTeam: (v) => update(i as 0 | 1 | 2, v),
                  setNotes: noteState.setNotes,
                  currentNotes: noteState.notes,
                })}
                autoFocus={i === 0}
              />
            </div>
          ))}
          <div>
            <label className="flex items-center gap-2 font-label text-[10px] uppercase tracking-widest text-on-surface-variant/50 mb-1.5">
              <span className="w-1.5 h-1.5 rounded-full bg-outline inline-block flex-shrink-0" />
              备注（可选，可多条）
            </label>
            <NoteTagInput
              notes={noteState.notes}
              onNotesChange={noteState.setNotes}
              draft={noteState.draft}
              onDraftChange={noteState.setDraft}
              placeholder="回车添加新备注"
            />
          </div>
        </div>
      </div>
      <div className="px-7 py-4 bg-surface-container/60 border-t border-outline-variant/10 rounded-b-xl flex items-center gap-3">
        <button onClick={onClose} className="flex-1 py-3 rounded-xl border border-outline-variant/20 text-sm font-label text-on-surface-variant hover:bg-surface-container-high transition-colors">
          取消
        </button>
        <button
          onClick={() => onSave(next, noteState.finalNotes())}
          disabled={!canSave}
          className="flex-1 py-3 rounded-xl border border-secondary/40 bg-secondary/10 text-sm font-bold text-secondary hover:bg-secondary/20 transition-colors flex items-center justify-center gap-2 disabled:opacity-40 disabled:cursor-not-allowed"
        >
          保存修改
        </button>
      </div>
    </ModalShell>
  )
}

// ── Add attack to existing group modal ────────────────────────────────────
function AddAttackModal({
  group, onClose, onSave,
}: {
  group: PjjcGroup
  onClose: () => void
  onSave: (teams: string[][], notes: string[]) => void
}): JSX.Element {
  const [inputs, setInputs] = useState<[string, string, string]>(['', '', ''])
  const noteState = useNoteTagState([])
  const next = inputs.map(parseLine) as string[][]
  const canSave = next.some(t => t.length > 0)

  const update = (idx: 0 | 1 | 2, v: string) => {
    setInputs(prev => {
      const out: [string, string, string] = [...prev] as [string, string, string]
      out[idx] = v
      return out
    })
  }

  return (
    <ModalShell onBackdrop={onClose}>
      <div className="flex items-center gap-4 px-7 pt-6 pb-5 border-b border-outline-variant/10">
        <div className="w-11 h-11 rounded-xl bg-secondary/15 border border-secondary/25 flex items-center justify-center flex-shrink-0">
          <span className="material-symbols-outlined text-secondary text-[22px]" style={{ fontVariationSettings: "'FILL' 1" }}>swords</span>
        </div>
        <div className="flex-1 min-w-0">
          <h3 className="text-base font-black tracking-tight">新增三方进攻</h3>
          <p className="text-[11px] text-on-surface-variant/60 mt-0.5 font-label truncate">
            防 1：{joinTeam(group.defenses[0])} · 防 2：{joinTeam(group.defenses[1])} · 防 3：{joinTeam(group.defenses[2])}
          </p>
        </div>
      </div>
      <div className="px-7 py-5 space-y-3">
        <div className="rounded-xl border border-secondary/20 bg-secondary/[0.04] px-4 pt-3 pb-4">
          <div className="flex items-center gap-2 mb-2.5">
            <span className="material-symbols-outlined text-secondary text-[15px]" style={{ fontVariationSettings: "'FILL' 1" }}>swords</span>
            <span className="font-label text-[10px] uppercase tracking-widest text-secondary/80">进攻方 · 三方对应</span>
          </div>
          <div className="space-y-2">
            {ATK_LABELS.map((label, i) => (
              <div key={i} className="flex items-center gap-2">
                <span className="font-label text-[10px] uppercase tracking-widest text-secondary/70 w-10 flex-shrink-0">{label}</span>
                <ModalInput
                  placeholder={`对应防 ${i + 1} 的进攻阵容（可留空）`}
                  value={inputs[i]}
                  onChange={e => update(i as 0 | 1 | 2, e.target.value)}
                  onPaste={createTeamPasteHandler({
                    setTeam: (v) => update(i as 0 | 1 | 2, v),
                    setNotes: noteState.setNotes,
                    currentNotes: noteState.notes,
                  })}
                  autoFocus={i === 0}
                />
              </div>
            ))}
          </div>
        </div>
        <div>
          <label className="flex items-center gap-1.5 font-label text-[10px] uppercase tracking-widest text-on-surface-variant/40 mb-1.5">
            <span className="material-symbols-outlined text-[13px]">edit_note</span>
            备注（可选，可多条）
          </label>
          <NoteTagInput
            notes={noteState.notes}
            onNotesChange={noteState.setNotes}
            draft={noteState.draft}
            onDraftChange={noteState.setDraft}
            placeholder="回车添加新备注"
          />
        </div>
      </div>
      <div className="px-7 py-4 bg-surface-container/60 border-t border-outline-variant/10 rounded-b-xl flex items-center gap-3">
        <button onClick={onClose} className="flex-1 py-3 rounded-xl border border-outline-variant/20 text-sm font-label text-on-surface-variant hover:bg-surface-container-high transition-colors">
          取消
        </button>
        <button
          onClick={() => onSave(next, noteState.finalNotes())}
          disabled={!canSave}
          className="flex-1 py-3 rounded-xl border border-secondary/40 bg-secondary/10 text-sm font-bold text-secondary hover:bg-secondary/20 transition-colors flex items-center justify-center gap-2 disabled:opacity-40 disabled:cursor-not-allowed"
        >
          保存
        </button>
      </div>
    </ModalShell>
  )
}

// ── Delete confirm modals ─────────────────────────────────────────────────
function DeleteGroupModal({
  group, onClose, onConfirm,
}: {
  group: PjjcGroup
  onClose: () => void
  onConfirm: () => void
}): JSX.Element {
  return (
    <ModalShell onBackdrop={onClose}>
      <div className="p-7 pb-5">
        <div className="flex items-start gap-4 mb-5">
          <div className="w-12 h-12 rounded-xl bg-error/15 border border-error/30 flex items-center justify-center flex-shrink-0">
            <span className="material-symbols-outlined text-error text-[24px]">delete</span>
          </div>
          <div className="flex-1 min-w-0">
            <h3 className="text-lg font-black tracking-tight mb-1">删除整组换防?</h3>
            <p className="text-xs text-on-surface-variant/70">该三防阵容及其所有进攻方记录将被永久删除，此操作不可撤销。</p>
          </div>
        </div>

        <div className="bg-surface-container rounded-lg p-4 space-y-2 border border-outline-variant/15">
          {SLOT_LABELS.map((label, i) => (
            <div key={i} className="flex items-baseline gap-2">
              <span className="font-label text-[10px] uppercase tracking-widest text-primary/70 w-9 flex-shrink-0">{label}</span>
              <span className="text-sm font-bold truncate text-on-surface">{joinTeam(group.defenses[i])}</span>
            </div>
          ))}
          <div className="grid grid-cols-2 gap-3 pt-3 border-t border-outline-variant/15">
            <div>
              <p className="font-label text-[9px] uppercase tracking-widest text-on-surface-variant/50 mb-0.5">进攻条数</p>
              <p className="text-xs font-mono">{group.attacks.length} 条（将全部删除）</p>
            </div>
            <div>
              <p className="font-label text-[9px] uppercase tracking-widest text-on-surface-variant/50 mb-0.5">最后更新</p>
              <p className="text-xs font-mono">{formatHomeworkDay(group.updatedAt)}</p>
            </div>
          </div>
        </div>

        <div className="mt-3 flex items-start gap-2 text-[11px] text-error font-label uppercase tracking-widest">
          <span className="material-symbols-outlined text-[14px] mt-px">warning</span>
          <span>删除后无法恢复，请谨慎操作。</span>
        </div>
      </div>
      <div className="px-7 py-4 bg-surface-container/60 border-t border-outline-variant/10 rounded-b-xl flex items-center gap-3">
        <button onClick={onClose} className="flex-1 py-3 rounded-xl border border-outline-variant/20 text-sm font-label text-on-surface-variant hover:bg-surface-container-high transition-colors">
          取消
        </button>
        <button onClick={onConfirm} className="flex-1 py-3 rounded-xl border border-error/40 bg-error/10 text-sm font-bold text-error hover:bg-error/20 transition-colors flex items-center justify-center gap-2">
          <span className="material-symbols-outlined text-base leading-none">delete</span>
          删除整组
        </button>
      </div>
    </ModalShell>
  )
}

function DeleteAttackModal({
  atk, onClose, onConfirm,
}: {
  atk: PjjcAttack
  onClose: () => void
  onConfirm: () => void
}): JSX.Element {
  return (
    <ModalShell onBackdrop={onClose}>
      <div className="p-7 pb-5">
        <div className="flex items-start gap-4 mb-5">
          <div className="w-12 h-12 rounded-xl bg-error/15 border border-error/30 flex items-center justify-center flex-shrink-0">
            <span className="material-symbols-outlined text-error text-[24px]">delete</span>
          </div>
          <div className="flex-1 min-w-0">
            <h3 className="text-lg font-black tracking-tight mb-1">删除这条三方进攻？</h3>
            <p className="text-xs text-on-surface-variant/70">仅删除此条进攻记录，三防阵容及其余进攻不受影响。</p>
          </div>
        </div>

        <div className="bg-surface-container rounded-lg p-4 space-y-2 border border-outline-variant/15">
          {ATK_LABELS.map((label, i) => (
            <div key={i} className="flex items-baseline gap-2">
              <span className="font-label text-[10px] uppercase tracking-widest text-secondary/70 w-9 flex-shrink-0">{label}</span>
              <span className="text-sm text-on-surface truncate">{joinTeam(atk.teams[i]) || <span className="text-outline-variant">—</span>}</span>
            </div>
          ))}
          {atk.notes.length > 0 && (
            <div className="flex flex-wrap items-center gap-1.5 pt-2 border-t border-outline-variant/15">
              {atk.notes.map((n, i) => <NoteChip key={i} text={n} />)}
            </div>
          )}
        </div>

        <div className="mt-3 flex items-start gap-2 text-[11px] text-error font-label uppercase tracking-widest">
          <span className="material-symbols-outlined text-[14px] mt-px">warning</span>
          <span>删除后无法恢复，请谨慎操作。</span>
        </div>
      </div>
      <div className="px-7 py-4 bg-surface-container/60 border-t border-outline-variant/10 rounded-b-xl flex items-center gap-3">
        <button onClick={onClose} className="flex-1 py-3 rounded-xl border border-outline-variant/20 text-sm font-label text-on-surface-variant hover:bg-surface-container-high transition-colors">
          取消
        </button>
        <button onClick={onConfirm} className="flex-1 py-3 rounded-xl border border-error/40 bg-error/10 text-sm font-bold text-error hover:bg-error/20 transition-colors flex items-center justify-center gap-2">
          <span className="material-symbols-outlined text-base leading-none">delete</span>
          删除该条
        </button>
      </div>
    </ModalShell>
  )
}

// ── Main view ─────────────────────────────────────────────────────────────
const PjjcView = forwardRef<PjjcViewHandle, {
  data: PjjcGroup[]
  setData: React.Dispatch<React.SetStateAction<PjjcGroup[]>>
  query: string
  onClearQuery: () => void
  /** 打开「清理旧作业」弹窗(全局,由父页面持有)。传了才渲染清理按钮。 */
  onCleanup?: () => void
}>(function PjjcView({ data, setData, query, onClearQuery, onCleanup }, ref) {
  // 初始就把除第一组外的所有组折叠 —— 首帧别渲染全部进攻行,否则切到本页会卡。
  const [collapsedIds, setCollapsedIds] = useState<Set<number>>(
    () => new Set(data.slice(1).map(d => d.id)),
  )

  const [isAddOpen, setIsAddOpen] = useState(false)
  const [editDefensesGroup, setEditDefensesGroup] = useState<PjjcGroup | null>(null)
  const [editAttackTarget, setEditAttackTarget] = useState<{ groupId: number; atk: PjjcAttack; group: PjjcGroup } | null>(null)
  const [deleteGroup, setDeleteGroup] = useState<PjjcGroup | null>(null)
  const [deleteAttackTarget, setDeleteAttackTarget] = useState<{ groupId: number; atk: PjjcAttack } | null>(null)
  const [addAttackTarget, setAddAttackTarget] = useState<PjjcGroup | null>(null)

  const [copiedKey, setCopiedKey] = useState<string | null>(null)
  const copyWithFeedback = (key: string, text: string) => {
    navigator.clipboard.writeText(text)
    setCopiedKey(key)
    setTimeout(() => setCopiedKey(null), 1500)
  }

  // 窄手机档（<sm）：组头右侧「日期 + 4 个操作图标」收成单个「更多 ⋯」浮层
  // （GroupMoreMenu，自管开合）、日期挪到备注后面，给三防角色名腾出整行宽度。
  const isPhone = useIsPhone()

  useImperativeHandle(ref, () => ({
    openAdd: () => setIsAddOpen(true),
  }), [])

  useEffect(() => {
    if (data.length > 1) {
      setCollapsedIds(new Set(data.slice(1).map(d => d.id)))
    }
  }, []) // eslint-disable-line react-hooks/exhaustive-deps

  const filtered = data
    .filter(d => matchesPjjc(d, query))
    .sort((a, b) => (a.updatedAt < b.updatedAt ? 1 : a.updatedAt > b.updatedAt ? -1 : 0))

  const totalAttacks = filtered.reduce((s, d) => s + d.attacks.length, 0)

  const toggleCollapse = (id: number) => {
    setCollapsedIds(prev => {
      const next = new Set(prev)
      next.has(id) ? next.delete(id) : next.add(id)
      return next
    })
  }

  const handleAdd = (defenses: string[][], notes: string[]) => {
    if (!defenses.every(d => d.length > 0)) return
    const now = new Date().toISOString()
    const key = defKey(defenses)
    setData(prev => {
      const existing = prev.find(d => defKey(d.defenses) === key)
      if (existing) {
        // 组已存在 —— 把新备注并进这个组。
        if (notes.length === 0) return prev
        return prev.map(d => {
          if (d.id !== existing.id) return d
          const merged = [...(d.notes ?? [])]
          for (const n of notes) if (!merged.includes(n)) merged.push(n)
          return { ...d, notes: merged, updatedAt: now }
        })
      }
      return [...prev, { id: Date.now(), defenses, updatedAt: now, attacks: [], notes }]
    })
    setIsAddOpen(false)
  }

  const handleEditDefenses = (defenses: string[][], notes: string[]) => {
    if (!editDefensesGroup) return
    setData(prev => prev.map(d =>
      d.id === editDefensesGroup.id ? { ...d, defenses, notes, updatedAt: new Date().toISOString() } : d
    ))
    setEditDefensesGroup(null)
  }

  const handleEditAttack = (teams: string[][], notes: string[]) => {
    if (!editAttackTarget) return
    const now = new Date().toISOString()
    setData(prev => prev.map(d =>
      d.id === editAttackTarget.groupId
        ? { ...d, updatedAt: now, attacks: d.attacks.map(a => a.id === editAttackTarget.atk.id ? { ...a, teams, notes, updatedAt: now } : a) }
        : d
    ))
    setEditAttackTarget(null)
  }

  const handleDelete = () => {
    if (!deleteGroup) return
    setData(prev => prev.filter(d => d.id !== deleteGroup.id))
    setDeleteGroup(null)
  }

  const handleDeleteAttack = () => {
    if (!deleteAttackTarget) return
    setData(prev => prev.map(d =>
      d.id === deleteAttackTarget.groupId
        ? { ...d, attacks: d.attacks.filter(a => a.id !== deleteAttackTarget.atk.id) }
        : d
    ))
    setDeleteAttackTarget(null)
  }

  const handleAddAttack = (teams: string[][], notes: string[]) => {
    if (!addAttackTarget) return
    const now = new Date().toISOString()
    setData(prev => prev.map(d =>
      d.id === addAttackTarget.id
        ? { ...d, updatedAt: now, attacks: [...d.attacks, { id: Date.now(), teams, notes, updatedAt: now }] }
        : d
    ))
    setAddAttackTarget(null)
  }

  return (
    <div className="px-4 md:px-8 py-6">
      {/* Stats strip —— 手机档允许换行（flex-wrap），右侧工具组整组落到下一行右对齐。 */}
      <div className="flex flex-wrap items-center gap-x-4 gap-y-2.5 md:gap-6 mb-5 px-1">
        <div className="flex items-center gap-2">
          <span className="font-label text-[10px] uppercase tracking-widest text-outline">Groups</span>
          <span className="text-base font-bold text-on-surface">{filtered.length}</span>
        </div>
        <span className="text-outline-variant">·</span>
        <div className="flex items-center gap-2">
          <span className="font-label text-[10px] uppercase tracking-widest text-outline">Attacks</span>
          <span className="text-base font-bold text-on-surface">{totalAttacks}</span>
        </div>
        {/* Showing 与 Attacks 同值、纯冗余；手机档（<sm）隐藏，顺带给统计行腾出宽度
            让「更多 ⋯」留在同一行不换行。桌面照旧。 */}
        <span className="text-outline-variant hidden sm:inline">·</span>
        <div className="hidden sm:flex items-center gap-2">
          <span className="font-label text-[10px] uppercase tracking-widest text-outline">Showing</span>
          <span className="text-base font-bold text-primary">
            {totalAttacks}<span className="text-on-surface-variant font-normal text-xs"> rows</span>
          </span>
        </div>
        {/* 桌面（≥lg）：带文字按钮。窄屏（<lg）：全部收进单个「更多 ⋯」浮层，不换行。 */}
        <div className="ml-auto hidden lg:flex items-center gap-2">
          {onCleanup && (
            <button
              onClick={onCleanup}
              className="px-3 py-1 rounded-md bg-surface-container-high text-on-surface-variant border border-outline-variant/15 font-label text-[11px] uppercase tracking-widest hover:text-error hover:border-error/30 transition-colors flex items-center gap-1"
              title="清理旧作业（按更新日期删除各类旧记录）"
            >
              <span className="material-symbols-outlined" style={{ fontSize: 14 }}>delete_sweep</span>清理
            </button>
          )}
          <button
            onClick={() => setCollapsedIds(new Set())}
            className="px-3 py-1 rounded-md bg-surface-container-high text-on-surface-variant border border-outline-variant/15 font-label text-[11px] uppercase tracking-widest hover:text-primary hover:border-primary/30 transition-colors flex items-center gap-1"
          >
            <span className="material-symbols-outlined" style={{ fontSize: 14 }}>unfold_more</span>全部展开
          </button>
          <button
            onClick={() => setCollapsedIds(new Set(filtered.map(d => d.id)))}
            className="px-3 py-1 rounded-md bg-surface-container-high text-on-surface-variant border border-outline-variant/15 font-label text-[11px] uppercase tracking-widest hover:text-primary hover:border-primary/30 transition-colors flex items-center gap-1"
          >
            <span className="material-symbols-outlined" style={{ fontSize: 14 }}>unfold_less</span>全部折叠
          </button>
        </div>
        <div className="ml-auto lg:hidden pr-4">
          <GroupMoreMenu
            wrapperClassName="shrink-0"
            items={[
              { icon: 'unfold_more', label: '全部展开', tone: 'primary', onClick: () => setCollapsedIds(new Set()) },
              { icon: 'unfold_less', label: '全部折叠', tone: 'primary', onClick: () => setCollapsedIds(new Set(filtered.map(d => d.id))) },
              ...(onCleanup ? [{ icon: 'delete_sweep', label: '清理', tone: 'danger' as const, onClick: onCleanup }] : []),
            ]}
          />
        </div>
      </div>

      {filtered.length === 0 ? (
        <div className="flex flex-col items-center justify-center text-center py-20">
          <div className="w-16 h-16 rounded-2xl bg-surface-container-high flex items-center justify-center mb-4">
            <span className="material-symbols-outlined text-primary text-3xl">{data.length === 0 ? 'swap_horiz' : 'search_off'}</span>
          </div>
          <h3 className="text-lg font-bold text-on-surface">{data.length === 0 ? '还没有换防记录' : '没有匹配的阵容'}</h3>
          <p className="text-sm text-on-surface-variant/70 mt-1 font-label">
            {data.length === 0 ? '点击右上角「新增」录入第一组三防阵容。' : (
              <>试试别的关键词，或者{' '}
              <button className="text-primary underline underline-offset-2" onClick={onClearQuery}>清空搜索</button></>
            )}
          </p>
        </div>
      ) : (
        <div className="bg-surface-container-lowest rounded-xl border border-white/5 overflow-hidden pb-2">
          {filtered.map((item, groupIndex) => {
            const isCollapsed = collapsedIds.has(item.id)
            const hasAttacks = item.attacks.length > 0
            const groupNotes = item.notes ?? []
            // 仅展开时才排序并渲染进攻行 —— 折叠组的进攻行不进 DOM，避免切到本页
            // 一次性渲染全部进攻行导致卡顿。
            const showAttacks = hasAttacks && !isCollapsed
            const sortedAttacks = showAttacks
              ? [...item.attacks].sort((a, b) => {
                  const la = a.teams.flat().join('')
                  const lb = b.teams.flat().join('')
                  return la < lb ? -1 : la > lb ? 1 : 0
                })
              : []

            return (
              <div key={item.id} className={groupIndex > 0 ? 'border-t border-white/[0.04]' : ''}>
                {/* Group header — 3 defenses stacked */}
                <div
                  className={`flex items-start gap-3 px-5 py-3 bg-gradient-to-r from-primary/[0.06] to-transparent transition-colors select-none ${hasAttacks ? 'cursor-pointer hover:from-primary/[0.12]' : ''}`}
                  onClick={e => {
                    if (!hasAttacks) return
                    if ((e.target as HTMLElement).closest('.header-actions')) return
                    toggleCollapse(item.id)
                  }}
                >
                  {hasAttacks ? (
                    <span
                      className="material-symbols-outlined text-outline shrink-0 transition-transform duration-200 mt-0.5"
                      style={{ fontSize: 18, transform: isCollapsed ? 'rotate(0deg)' : 'rotate(90deg)' }}
                    >chevron_right</span>
                  ) : (
                    <span className="w-[18px] shrink-0" aria-hidden="true" />
                  )}
                  <span className="material-symbols-outlined text-primary shrink-0 mt-0.5" style={{ fontSize: 16, fontVariationSettings: "'FILL' 1" }}>shield</span>
                  <div className="flex-1 min-w-0 space-y-0.5">
                    {SLOT_LABELS.map((label, i) => (
                      <div key={i} className="flex items-baseline gap-2 text-[14px] font-bold tracking-tight">
                        <span className="font-label text-[9.5px] uppercase tracking-widest text-primary/55 w-9 flex-shrink-0">{label}</span>
                        <div className="flex flex-wrap items-center gap-x-0.5">
                          {item.defenses[i].map((c, j) => (
                            <span key={j} className="text-primary">
                              <Highlight text={c} query={query} />
                              {j < item.defenses[i].length - 1 && <span className="text-primary/40">、</span>}
                            </span>
                          ))}
                        </div>
                      </div>
                    ))}
                    {groupNotes.length > 0 && (
                      <NoteChipList notes={groupNotes} query={query} />
                    )}
                    {/* 窄手机档：日期挪到备注后面，把整行宽度让给三防角色名 */}
                    {isPhone && (
                      <div className="mt-1 font-label text-[10px] uppercase tracking-widest text-outline">{formatHomeworkDay(item.updatedAt)}</div>
                    )}
                  </div>
                  {isPhone ? (
                    <GroupMoreMenu items={[
                      { icon: 'add', label: '新增三方进攻', tone: 'secondary', onClick: () => setAddAttackTarget(item) },
                      { icon: 'content_copy', label: '复制三防阵容', tone: 'primary', onClick: () => copyWithFeedback(`pdef-${item.id}`, copyDefensesText(item)) },
                      { icon: 'edit', label: '编辑三防阵容', onClick: () => setEditDefensesGroup(item) },
                      { icon: 'delete', label: '删除整组', tone: 'danger', onClick: () => setDeleteGroup(item) },
                    ]} />
                  ) : (
                    <div className="header-actions flex items-center gap-1 shrink-0 mt-0.5">
                      <span className="font-label text-[10px] uppercase tracking-widest text-outline mr-2">{formatHomeworkDay(item.updatedAt)}</span>
                      <button className="p-1.5 rounded-md hover:bg-surface-container-high transition-colors text-on-surface-variant hover:text-secondary" title="新增三方进攻" onClick={() => setAddAttackTarget(item)}>
                        <span className="material-symbols-outlined" style={{ fontSize: 16 }}>add</span>
                      </button>
                      <button
                        className={`p-1.5 rounded-md transition-colors ${copiedKey === `pdef-${item.id}` ? 'text-secondary' : 'text-on-surface-variant hover:bg-surface-container-high'}`}
                        title="复制三防阵容"
                        onClick={() => copyWithFeedback(`pdef-${item.id}`, copyDefensesText(item))}
                      >
                        <span className="material-symbols-outlined" style={{ fontSize: 16 }}>{copiedKey === `pdef-${item.id}` ? 'check' : 'content_copy'}</span>
                      </button>
                      <button className="p-1.5 rounded-md hover:bg-surface-container-high transition-colors text-on-surface-variant" title="编辑三防阵容" onClick={() => setEditDefensesGroup(item)}>
                        <span className="material-symbols-outlined" style={{ fontSize: 16 }}>edit</span>
                      </button>
                      <button className="p-1.5 rounded-md hover:bg-error/10 transition-colors text-on-surface-variant hover:text-error" title="删除整组" onClick={() => setDeleteGroup(item)}>
                        <span className="material-symbols-outlined" style={{ fontSize: 16 }}>delete</span>
                      </button>
                    </div>
                  )}
                </div>

                {showAttacks && (
                <div className="collapse-body">
                  <div className="inner">
                    <div className="py-1">
                      {sortedAttacks.map((atk, idx) => {
                        // 三攻槽 —— 桌面单行省略号、手机换行铺满，两套布局复用同一份渲染。
                        const slotRows = (wrap: boolean): JSX.Element[] => ATK_LABELS.map((label, i) => (
                          <div key={i} className={`flex items-baseline gap-2 atk-text${wrap ? ' wrap' : ''}`}>
                            <span className="font-label text-[9.5px] uppercase tracking-widest text-secondary/55 w-9 flex-shrink-0">{label}</span>
                            <span className={`flex-1 min-w-0${wrap ? '' : ' truncate'}`}>
                              {atk.teams[i].length === 0 ? (
                                <span className="text-outline-variant/50">—</span>
                              ) : atk.teams[i].map((c, j) => (
                                <span key={j}>
                                  <span className="rest"><Highlight text={c} query={query} /></span>
                                  {j < atk.teams[i].length - 1 && <span className="sep">、</span>}
                                </span>
                              ))}
                            </span>
                          </div>
                        ))
                        const menuItems = [
                          { icon: 'content_copy', label: '复制', tone: 'primary' as const, onClick: () => copyWithFeedback(`patk-${atk.id}`, atk.teams.map((t, i) => `${ATK_LABELS[i]}：${copyTeamText(t, [])}`).join('\n') + (atk.notes.length ? `\n备注：${atk.notes.join(' / ')}` : '')) },
                          { icon: 'edit', label: '编辑', tone: 'secondary' as const, onClick: () => setEditAttackTarget({ groupId: item.id, atk, group: item }) },
                          { icon: 'delete', label: '删除', tone: 'danger' as const, onClick: () => setDeleteAttackTarget({ groupId: item.id, atk }) },
                        ]
                        return isPhone ? (
                          // 手机端：三攻槽换行铺满；日期挪到下方；三个操作收进常驻「更多 ⋯」。
                          <div key={atk.id} className="flex items-start gap-2.5 pl-3 pr-5 py-2 border-t border-white/[0.02] first:border-t-0">
                            <div className="idx" style={{ paddingTop: 3 }}>{String(idx + 1).padStart(2, '0')}</div>
                            <div className="flex-1 min-w-0 space-y-0.5">
                              {slotRows(true)}
                              <NoteChipList notes={atk.notes} query={query} />
                              <div className="mt-1 font-label text-[10px] uppercase tracking-widest text-outline/70">{formatHomeworkDay(atk.updatedAt)}</div>
                            </div>
                            <GroupMoreMenu items={menuItems} />
                          </div>
                        ) : (
                          <div key={atk.id} className="atk-row" style={{ alignItems: 'flex-start' }}>
                            <div className="idx" style={{ paddingTop: 4 }}>{String(idx + 1).padStart(2, '0')}</div>
                            <div className="min-w-0 space-y-0.5 py-0.5">
                              {slotRows(false)}
                              <NoteChipList notes={atk.notes} query={query} />
                            </div>
                            <div className="font-label text-[10px] uppercase tracking-widest text-outline/70 whitespace-nowrap" style={{ paddingTop: 4 }}>
                              {formatHomeworkDay(atk.updatedAt)}
                            </div>
                            <div className="row-actions" style={{ paddingTop: 2 }}>
                              <button
                                className={`p-1.5 rounded transition-colors ${copiedKey === `patk-${atk.id}` ? 'text-secondary' : 'text-on-surface-variant/50 hover:text-primary hover:bg-surface-container-high'}`}
                                title="复制三方进攻"
                                onClick={() => copyWithFeedback(
                                  `patk-${atk.id}`,
                                  atk.teams.map((t, i) => `${ATK_LABELS[i]}：${copyTeamText(t, [])}`).join('\n')
                                    + (atk.notes.length ? `\n备注：${atk.notes.join(' / ')}` : '')
                                )}
                              >
                                <span className="material-symbols-outlined" style={{ fontSize: 15 }}>{copiedKey === `patk-${atk.id}` ? 'check' : 'content_copy'}</span>
                              </button>
                              <button className="p-1.5 rounded text-on-surface-variant/50 hover:text-secondary hover:bg-surface-container-high transition-colors" title="编辑" onClick={() => setEditAttackTarget({ groupId: item.id, atk, group: item })}>
                                <span className="material-symbols-outlined" style={{ fontSize: 15 }}>edit</span>
                              </button>
                              <button className="p-1.5 rounded text-on-surface-variant/50 hover:text-error hover:bg-error/10 transition-colors" title="删除该条" onClick={() => setDeleteAttackTarget({ groupId: item.id, atk })}>
                                <span className="material-symbols-outlined" style={{ fontSize: 15 }}>delete</span>
                              </button>
                            </div>
                          </div>
                        )
                      })}
                    </div>
                  </div>
                </div>
                )}
              </div>
            )
          })}
        </div>
      )}

      {/* Modals */}
      {isAddOpen && (
        <AddPjjcModal onClose={() => setIsAddOpen(false)} onSave={handleAdd} />
      )}
      {editDefensesGroup && (
        <EditDefensesModal group={editDefensesGroup} onClose={() => setEditDefensesGroup(null)} onSave={handleEditDefenses} />
      )}
      {editAttackTarget && (
        <EditAttackModal atk={editAttackTarget.atk} group={editAttackTarget.group} onClose={() => setEditAttackTarget(null)} onSave={handleEditAttack} />
      )}
      {deleteGroup && (
        <DeleteGroupModal group={deleteGroup} onClose={() => setDeleteGroup(null)} onConfirm={handleDelete} />
      )}
      {deleteAttackTarget && (
        <DeleteAttackModal atk={deleteAttackTarget.atk} onClose={() => setDeleteAttackTarget(null)} onConfirm={handleDeleteAttack} />
      )}
      {addAttackTarget && (
        <AddAttackModal group={addAttackTarget} onClose={() => setAddAttackTarget(null)} onSave={handleAddAttack} />
      )}
    </div>
  )
})

export default PjjcView
