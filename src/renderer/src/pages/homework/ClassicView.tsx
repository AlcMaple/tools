import { useEffect, useImperativeHandle, useState, forwardRef } from 'react'
import {
  ClassicGroup, ClassicTeam,
  Highlight, ModalShell, ModalButton, FormField, ModalInput,
  NoteChip, NoteChipList, NoteTagInput, useNoteTagState, copyTeamText, notesEqual,
  createTeamPasteHandler,
  commonPrefixLen, matchesClassic, formatHomeworkDay, cleanCharName,
  GroupMoreMenu,
} from './shared'
import { useIsPhone } from '../../hooks/useMediaQuery'

export interface ClassicViewHandle {
  openAdd: () => void
}

// ── Add modal (new classic group) ──────────────────────────
function AddClassicModal({
  titleInput, teamInput,
  setTitleInput, setTeamInput,
  onClose, onSave,
}: {
  titleInput: string; teamInput: string
  setTitleInput: (v: string) => void
  setTeamInput: (v: string) => void
  onClose: () => void; onSave: (notes: string[]) => void
}): JSX.Element {
  const noteState = useNoteTagState([])
  const canSave = titleInput.trim().length > 0 && teamInput.trim().length > 0
  return (
    <ModalShell onBackdrop={onClose}>
      <div className="flex items-center gap-4 px-7 pt-6 pb-5 border-b border-outline-variant/10">
        <div className="w-11 h-11 rounded-xl bg-tertiary/15 border border-tertiary/25 flex items-center justify-center flex-shrink-0">
          <span className="material-symbols-outlined text-tertiary text-[22px]" style={{ fontVariationSettings: "'FILL' 1" }}>auto_awesome</span>
        </div>
        <div>
          <h3 className="text-base font-black tracking-tight">新增经典阵容</h3>
          <p className="text-[11px] text-on-surface-variant/60 mt-0.5 font-label">记录一个常用阵容主题与首条阵容</p>
        </div>
      </div>

      <div className="px-7 py-5 space-y-3">
        <div className="rounded-xl border border-tertiary/20 bg-tertiary/[0.04] px-4 pt-3 pb-4">
          <div className="flex items-center gap-2 mb-2.5">
            <span className="material-symbols-outlined text-tertiary text-[15px]" style={{ fontVariationSettings: "'FILL' 1" }}>auto_awesome</span>
            <span className="font-label text-[10px] uppercase tracking-widest text-tertiary/80">主题标题</span>
          </div>
          <ModalInput
            placeholder="例：无奶平推（经典三坦+魔女+涅比亚）"
            value={titleInput}
            onChange={e => setTitleInput(e.target.value)}
            autoFocus
          />
          <p className="mt-1.5 font-label text-[10px] text-on-surface-variant/40">支持括号说明，如「无奶平推（经典三坦+魔女+涅比亚）」</p>
        </div>

        <div className="flex items-center justify-center">
          <div className="flex items-center gap-1 text-on-surface-variant/30 text-[11px] font-label uppercase tracking-widest">
            <span className="material-symbols-outlined text-[16px]">arrow_downward</span>
            阵容
          </div>
        </div>

        <div className="rounded-xl border border-secondary/20 bg-secondary/[0.04] px-4 pt-3 pb-4">
          <div className="flex items-center gap-2 mb-2.5">
            <span className="material-symbols-outlined text-secondary text-[15px]" style={{ fontVariationSettings: "'FILL' 1" }}>group</span>
            <span className="font-label text-[10px] uppercase tracking-widest text-secondary/80">阵容</span>
          </div>
          <ModalInput
            placeholder="例：els、七七香、涅比亚、猪妹、春剑"
            value={teamInput}
            onChange={e => setTeamInput(e.target.value)}
          />
          <p className="mt-1.5 font-label text-[10px] text-on-surface-variant/40">用顿号 、 分隔，最多 5 名角色</p>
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
            placeholder="如：叠叠乐 — 回车添加新备注"
          />
          <p className="mt-1.5 font-label text-[10px] text-on-surface-variant/40">回车提交一条；点 ✕ 移除</p>
        </div>
      </div>

      <div className="px-7 py-4 bg-surface-container/60 border-t border-outline-variant/10 rounded-b-xl flex items-center gap-3">
        <ModalButton variant="cancel" onClick={onClose}>取消</ModalButton>
        <ModalButton variant="tertiary" onClick={() => onSave(noteState.finalNotes())} disabled={!canSave}>
          保存
        </ModalButton>
      </div>
    </ModalShell>
  )
}

// ── Edit title modal ───────────────────────────────────────
function EditTitleModal({
  group, onClose, onSave,
}: {
  group: ClassicGroup
  onClose: () => void
  onSave: (newTitle: string) => void
}): JSX.Element {
  const [value, setValue] = useState(group.title)
  const canSave = value.trim().length > 0 && value.trim() !== group.title
  return (
    <ModalShell onBackdrop={onClose}>
      <div className="p-7 pb-5">
        <div className="flex items-start gap-4 mb-6">
          <div className="w-12 h-12 rounded-xl bg-tertiary/15 border border-tertiary/30 flex items-center justify-center flex-shrink-0">
            <span className="material-symbols-outlined text-tertiary text-[24px]" style={{ fontVariationSettings: "'FILL' 1" }}>auto_awesome</span>
          </div>
          <div className="flex-1 min-w-0">
            <h3 className="text-lg font-black tracking-tight mb-1">编辑主题标题</h3>
            <p className="text-xs text-on-surface-variant/70">修改标题不会影响该主题下的阵容列表。</p>
          </div>
        </div>

        <div className="bg-surface-container rounded-lg p-5 space-y-4 border border-outline-variant/15">
          <div className="pb-4 border-b border-outline-variant/15">
            <p className="font-label text-[9px] uppercase tracking-widest text-on-surface-variant/50 mb-0.5">阵容条数</p>
            <p className="text-xs font-mono">{group.teams.length} 条</p>
          </div>
          <FormField label="标题" dot="bg-tertiary">
            <ModalInput value={value} onChange={e => setValue(e.target.value)} autoFocus />
          </FormField>
        </div>
      </div>
      <div className="px-7 py-4 bg-surface-container/60 border-t border-outline-variant/10 rounded-b-xl flex items-center gap-3">
        <ModalButton variant="cancel" onClick={onClose}>取消</ModalButton>
        <ModalButton variant="tertiary" onClick={() => onSave(value.trim())} disabled={!canSave}>
          保存修改
        </ModalButton>
      </div>
    </ModalShell>
  )
}

// ── Edit team modal ────────────────────────────────────────
function EditTeamModal({
  team, group, onClose, onSave,
}: {
  team: ClassicTeam
  /** 所属经典组 —— 顶部上下文显示这条阵容属于哪个主题,而不是重复下方正在编辑的阵容。 */
  group: ClassicGroup
  onClose: () => void
  onSave: (team: string[], notes: string[]) => void
}): JSX.Element {
  const [teamValue, setTeamValue] = useState(team.team.join('、'))
  const noteState = useNoteTagState(team.notes)
  const teamChanged = teamValue.trim() !== team.team.join('、')
  const finalNotes = noteState.finalNotes()
  const notesChanged = !notesEqual(finalNotes, team.notes)
  const canSave = teamValue.trim().length > 0 && (teamChanged || notesChanged)
  return (
    <ModalShell onBackdrop={onClose}>
      <div className="p-7 pb-5">
        <div className="flex items-start gap-4 mb-6">
          <div className="w-12 h-12 rounded-xl bg-secondary/15 border border-secondary/30 flex items-center justify-center flex-shrink-0">
            <span className="material-symbols-outlined text-secondary text-[24px]" style={{ fontVariationSettings: "'FILL' 1" }}>group</span>
          </div>
          <div className="flex-1 min-w-0">
            <h3 className="text-lg font-black tracking-tight mb-1">编辑阵容</h3>
            <p className="text-xs text-on-surface-variant/70">修改这条阵容的角色列表或备注信息。</p>
          </div>
        </div>

        <div className="bg-surface-container rounded-lg p-5 space-y-4 border border-outline-variant/15">
          <div className="pb-4 border-b border-outline-variant/15">
            <p className="font-label text-[9px] uppercase tracking-widest text-on-surface-variant/50 mb-1.5">主题</p>
            <p className="text-sm text-on-surface-variant/70 font-mono">{group.title}</p>
          </div>
          <FormField label="阵容角色" dot="bg-secondary" hint="用顿号 、 分隔，最多 5 名角色">
            <ModalInput
              value={teamValue}
              onChange={e => setTeamValue(e.target.value)}
              onPaste={createTeamPasteHandler({
                setTeam: setTeamValue,
                setNotes: noteState.setNotes,
                currentNotes: noteState.notes,
              })}
              autoFocus
            />
          </FormField>
          <FormField label="备注（可选，可多条）" dot="bg-outline" hint="回车提交一条；点 ✕ 移除">
            <NoteTagInput
              notes={noteState.notes}
              onNotesChange={noteState.setNotes}
              draft={noteState.draft}
              onDraftChange={noteState.setDraft}
              placeholder="如：叠叠乐 — 回车添加新备注"
            />
          </FormField>
        </div>
      </div>
      <div className="px-7 py-4 bg-surface-container/60 border-t border-outline-variant/10 rounded-b-xl flex items-center gap-3">
        <ModalButton variant="cancel" onClick={onClose}>取消</ModalButton>
        <ModalButton variant="secondary" onClick={() => onSave(teamValue.split('、').map(s => cleanCharName(s)).filter(Boolean), noteState.finalNotes())} disabled={!canSave}>
          保存修改
        </ModalButton>
      </div>
    </ModalShell>
  )
}

// ── Add team to existing group modal ───────────────────────
function AddTeamModal({
  group, onClose, onSave,
}: {
  group: ClassicGroup
  onClose: () => void
  onSave: (team: string[], notes: string[]) => void
}): JSX.Element {
  const [teamValue, setTeamValue] = useState('')
  const noteState = useNoteTagState([])
  const canSave = teamValue.trim().length > 0
  return (
    <ModalShell onBackdrop={onClose}>
      <div className="flex items-center gap-4 px-7 pt-6 pb-5 border-b border-outline-variant/10">
        <div className="w-11 h-11 rounded-xl bg-secondary/15 border border-secondary/25 flex items-center justify-center flex-shrink-0">
          <span className="material-symbols-outlined text-secondary text-[22px]" style={{ fontVariationSettings: "'FILL' 1" }}>group</span>
        </div>
        <div className="flex-1 min-w-0">
          <h3 className="text-base font-black tracking-tight">新增阵容</h3>
          <p className="text-[11px] text-on-surface-variant/60 mt-0.5 font-label truncate">主题：{group.title}</p>
        </div>
      </div>
      <div className="px-7 py-5 space-y-3">
        <div className="rounded-xl border border-secondary/20 bg-secondary/[0.04] px-4 pt-3 pb-4">
          <div className="flex items-center gap-2 mb-2.5">
            <span className="material-symbols-outlined text-secondary text-[15px]" style={{ fontVariationSettings: "'FILL' 1" }}>group</span>
            <span className="font-label text-[10px] uppercase tracking-widest text-secondary/80">阵容</span>
          </div>
          <ModalInput
            placeholder="例：els、七七香、涅比亚、猪妹、春剑"
            value={teamValue}
            onChange={e => setTeamValue(e.target.value)}
            onPaste={createTeamPasteHandler({
              setTeam: setTeamValue,
              setNotes: noteState.setNotes,
              currentNotes: noteState.notes,
            })}
            autoFocus
          />
          <p className="mt-1.5 font-label text-[10px] text-on-surface-variant/40">用顿号 、 分隔，最多 5 名角色</p>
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
            placeholder="如：叠叠乐 — 回车添加新备注"
          />
          <p className="mt-1.5 font-label text-[10px] text-on-surface-variant/40">回车提交一条；点 ✕ 移除</p>
        </div>
      </div>
      <div className="px-7 py-4 bg-surface-container/60 border-t border-outline-variant/10 rounded-b-xl flex items-center gap-3">
        <ModalButton variant="cancel" onClick={onClose}>取消</ModalButton>
        <ModalButton variant="secondary" onClick={() => onSave(teamValue.split('、').map(s => cleanCharName(s)).filter(Boolean), noteState.finalNotes())} disabled={!canSave}>
          保存
        </ModalButton>
      </div>
    </ModalShell>
  )
}

// ── Delete group modal ─────────────────────────────────────
function DeleteClassicModal({
  group, onClose, onConfirm,
}: {
  group: ClassicGroup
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
            <h3 className="text-lg font-black tracking-tight mb-1">删除整个主题?</h3>
            <p className="text-xs text-on-surface-variant/70">该经典阵容主题及其所有阵容将被永久删除，此操作不可撤销。</p>
          </div>
        </div>

        <div className="bg-surface-container rounded-lg p-4 space-y-3 border border-outline-variant/15">
          <div className="flex items-start gap-3">
            <div className="w-10 h-10 rounded-lg border border-white/5 bg-gradient-to-b from-surface-container-high/50 to-surface-container-lowest flex items-center justify-center flex-shrink-0">
              <span className="material-symbols-outlined text-tertiary text-[20px]" style={{ fontVariationSettings: "'FILL' 1" }}>auto_awesome</span>
            </div>
            <div className="flex-1 min-w-0">
              <p className="text-sm font-bold truncate">{group.title}</p>
              <p className="font-label text-[10px] uppercase tracking-widest text-on-surface-variant/60 mt-0.5">主题</p>
            </div>
          </div>
          <div className="grid grid-cols-2 gap-3 pt-3 border-t border-outline-variant/15">
            <div>
              <p className="font-label text-[9px] uppercase tracking-widest text-on-surface-variant/50 mb-0.5">阵容条数</p>
              <p className="text-xs font-mono">{group.teams.length} 条（将全部删除）</p>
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
        <ModalButton variant="cancel" onClick={onClose}>取消</ModalButton>
        <ModalButton variant="danger" icon="delete" onClick={onConfirm}>删除整组</ModalButton>
      </div>
    </ModalShell>
  )
}

// ── Delete team modal ──────────────────────────────────────
function DeleteTeamModal({
  team, onClose, onConfirm,
}: {
  team: ClassicTeam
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
            <h3 className="text-lg font-black tracking-tight mb-1">删除这条阵容？</h3>
            <p className="text-xs text-on-surface-variant/70">仅删除此条阵容，主题及其余阵容不受影响。</p>
          </div>
        </div>

        <div className="bg-surface-container rounded-lg p-4 space-y-3 border border-outline-variant/15">
          <div className="flex flex-wrap items-center gap-x-0.5 text-sm font-bold">
            {team.team.map((c, i) => (
              <span key={i} className="text-on-surface">
                {c}{i < team.team.length - 1 && <span className="text-outline-variant mx-0.5">、</span>}
              </span>
            ))}
            <span className="ml-2 font-label text-[10px] uppercase tracking-widest text-outline/70">{team.team.length}/5</span>
          </div>
          {team.notes.length > 0 && (
            <div className="flex flex-wrap items-center gap-1.5">
              {team.notes.map((n, i) => <NoteChip key={i} text={n} />)}
            </div>
          )}
        </div>

        <div className="mt-3 flex items-start gap-2 text-[11px] text-error font-label uppercase tracking-widest">
          <span className="material-symbols-outlined text-[14px] mt-px">warning</span>
          <span>删除后无法恢复，请谨慎操作。</span>
        </div>
      </div>
      <div className="px-7 py-4 bg-surface-container/60 border-t border-outline-variant/10 rounded-b-xl flex items-center gap-3">
        <ModalButton variant="cancel" onClick={onClose}>取消</ModalButton>
        <ModalButton variant="danger" icon="delete" onClick={onConfirm}>删除该条</ModalButton>
      </div>
    </ModalShell>
  )
}

// ── Main view ──────────────────────────────────────────────
const ClassicView = forwardRef<ClassicViewHandle, {
  data: ClassicGroup[]
  setData: React.Dispatch<React.SetStateAction<ClassicGroup[]>>
  query: string
  onClearQuery: () => void
  /** 打开「清理旧作业」弹窗(全局,由父页面持有)。传了才渲染清理按钮。 */
  onCleanup?: () => void
}>(function ClassicView({ data, setData, query, onClearQuery, onCleanup }, ref) {
  // 初始就把除第一组外的所有组折叠 —— 首帧别渲染全部阵容行,否则切到本页会卡。
  const [collapsedIds, setCollapsedIds] = useState<Set<number>>(
    () => new Set(data.slice(1).map(d => d.id)),
  )

  const [isAddOpen, setIsAddOpen] = useState(false)
  const [titleInput, setTitleInput] = useState('')
  const [teamInput, setTeamInput] = useState('')

  const [editTitleGroup, setEditTitleGroup] = useState<ClassicGroup | null>(null)
  const [editTeamTarget, setEditTeamTarget] = useState<{ groupId: number; team: ClassicTeam; group: ClassicGroup } | null>(null)
  const [deleteGroup, setDeleteGroup] = useState<ClassicGroup | null>(null)
  const [deleteTeamTarget, setDeleteTeamTarget] = useState<{ groupId: number; team: ClassicTeam } | null>(null)
  const [addTeamTarget, setAddTeamTarget] = useState<ClassicGroup | null>(null)

  const [copiedKey, setCopiedKey] = useState<string | null>(null)
  const copyWithFeedback = (key: string, text: string) => {
    navigator.clipboard.writeText(text)
    setCopiedKey(key)
    setTimeout(() => setCopiedKey(null), 1500)
  }

  // 窄手机档（<sm）：组头右侧「日期 + 4 个操作图标」收成单个「更多 ⋯」浮层
  // （GroupMoreMenu，自管开合），日期挪到标题下方，给主题标题腾出宽度。
  const isPhone = useIsPhone()

  useImperativeHandle(ref, () => ({
    openAdd: () => {
      setTitleInput('')
      setTeamInput('')
      setIsAddOpen(true)
    },
  }), [])

  useEffect(() => {
    if (data.length > 1) {
      setCollapsedIds(new Set(data.slice(1).map(d => d.id)))
    }
  }, []) // eslint-disable-line react-hooks/exhaustive-deps

  // 标题（组）按时间降序：最近改动的排最前。updatedAt 是 YYYY-MM-DD，同一天
  // 的用 id（创建时的 Date.now() 毫秒）降序兜底，跟组内阵容排序保持一致。
  const filtered = data
    .filter(d => matchesClassic(d, query))
    .sort((a, b) => {
      const t = b.updatedAt.localeCompare(a.updatedAt)
      return t !== 0 ? t : b.id - a.id
    })

  const totalTeams = filtered.reduce((s, d) => s + d.teams.length, 0)

  const toggleCollapse = (id: number) => {
    setCollapsedIds(prev => {
      const next = new Set(prev)
      next.has(id) ? next.delete(id) : next.add(id)
      return next
    })
  }

  const handleAdd = (notes: string[]) => {
    const title = titleInput.trim()
    const team = teamInput.split('、').map(s => cleanCharName(s)).filter(Boolean)
    if (!title || !team.length) return
    const now = new Date().toISOString()
    setData(prev => {
      const existing = prev.find(d => d.title === title)
      if (existing) {
        // 往已有组里加阵容:新条目和所属组都拿今天的日期(清理按组日期判断,组日期要反映组内最近活动)。
        return prev.map(d =>
          d.id === existing.id
            ? { ...d, updatedAt: now, teams: [...d.teams, { id: Date.now(), team, notes, updatedAt: now }] }
            : d
        )
      }
      // New group: group + first team share the same date.
      return [...prev, { id: Date.now(), title, updatedAt: now, teams: [{ id: Date.now() + 1, team, notes, updatedAt: now }] }]
    })
    setIsAddOpen(false)
  }

  const handleEditTitle = (newTitle: string) => {
    if (!editTitleGroup) return
    setData(prev => prev.map(d =>
      d.id === editTitleGroup.id ? { ...d, title: newTitle, updatedAt: new Date().toISOString() } : d
    ))
    setEditTitleGroup(null)
  }

  const handleEditTeam = (team: string[], notes: string[]) => {
    if (!editTeamTarget) return
    const now = new Date().toISOString()
    setData(prev => prev.map(d =>
      d.id === editTeamTarget.groupId
        ? { ...d, updatedAt: now, teams: d.teams.map(t => t.id === editTeamTarget.team.id ? { ...t, team, notes, updatedAt: now } : t) }
        : d
    ))
    setEditTeamTarget(null)
  }

  const handleDelete = () => {
    if (!deleteGroup) return
    setData(prev => prev.filter(d => d.id !== deleteGroup.id))
    setDeleteGroup(null)
  }

  const handleDeleteTeam = () => {
    if (!deleteTeamTarget) return
    setData(prev => prev.map(d =>
      d.id === deleteTeamTarget.groupId
        ? { ...d, teams: d.teams.filter(t => t.id !== deleteTeamTarget.team.id) }
        : d
    ))
    setDeleteTeamTarget(null)
  }

  const handleAddTeam = (team: string[], notes: string[]) => {
    if (!addTeamTarget) return
    const now = new Date().toISOString()
    setData(prev => prev.map(d =>
      d.id === addTeamTarget.id
        ? { ...d, updatedAt: now, teams: [...d.teams, { id: Date.now(), team, notes, updatedAt: now }] }
        : d
    ))
    setAddTeamTarget(null)
  }

  return (
    <div className="px-4 md:px-8 py-6">
      {/* Stats strip —— 手机档允许换行（flex-wrap），右侧工具组整组落到下一行右对齐。 */}
      <div className="flex flex-wrap items-center gap-x-4 gap-y-2.5 md:gap-6 mb-5 px-1">
        <div className="flex items-center gap-2">
          <span className="font-label text-[10px] uppercase tracking-widest text-outline">Themes</span>
          <span className="text-base font-bold text-on-surface">{filtered.length}</span>
        </div>
        <span className="text-outline-variant">·</span>
        <div className="flex items-center gap-2">
          <span className="font-label text-[10px] uppercase tracking-widest text-outline">Teams</span>
          <span className="text-base font-bold text-on-surface">{totalTeams}</span>
        </div>
        {/* Showing 与 Teams 同值、纯冗余；手机档（<sm）隐藏，顺带给统计行腾出宽度
            让「更多 ⋯」留在同一行不换行。桌面照旧。 */}
        <span className="text-outline-variant hidden sm:inline">·</span>
        <div className="hidden sm:flex items-center gap-2">
          <span className="font-label text-[10px] uppercase tracking-widest text-outline">Showing</span>
          <span className="text-base font-bold text-tertiary">
            {totalTeams}<span className="text-on-surface-variant font-normal text-xs"> rows</span>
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
            className="px-3 py-1 rounded-md bg-surface-container-high text-on-surface-variant border border-outline-variant/15 font-label text-[11px] uppercase tracking-widest hover:text-tertiary hover:border-tertiary/30 transition-colors flex items-center gap-1"
          >
            <span className="material-symbols-outlined" style={{ fontSize: 14 }}>unfold_more</span>全部展开
          </button>
          <button
            onClick={() => setCollapsedIds(new Set(filtered.map(d => d.id)))}
            className="px-3 py-1 rounded-md bg-surface-container-high text-on-surface-variant border border-outline-variant/15 font-label text-[11px] uppercase tracking-widest hover:text-tertiary hover:border-tertiary/30 transition-colors flex items-center gap-1"
          >
            <span className="material-symbols-outlined" style={{ fontSize: 14 }}>unfold_less</span>全部折叠
          </button>
        </div>
        <div className="ml-auto lg:hidden pr-4">
          <GroupMoreMenu
            wrapperClassName="shrink-0"
            items={[
              { icon: 'unfold_more', label: '全部展开', tone: 'tertiary', onClick: () => setCollapsedIds(new Set()) },
              { icon: 'unfold_less', label: '全部折叠', tone: 'tertiary', onClick: () => setCollapsedIds(new Set(filtered.map(d => d.id))) },
              ...(onCleanup ? [{ icon: 'delete_sweep', label: '清理', tone: 'danger' as const, onClick: onCleanup }] : []),
            ]}
          />
        </div>
      </div>

      {filtered.length === 0 ? (
        <div className="flex flex-col items-center justify-center text-center py-20">
          <div className="w-16 h-16 rounded-2xl bg-surface-container-high flex items-center justify-center mb-4">
            <span className="material-symbols-outlined text-tertiary text-3xl">{data.length === 0 ? 'auto_awesome' : 'search_off'}</span>
          </div>
          <h3 className="text-lg font-bold text-on-surface">{data.length === 0 ? '还没有经典阵容' : '没有匹配的阵容'}</h3>
          <p className="text-sm text-on-surface-variant/70 mt-1 font-label">
            {data.length === 0 ? '点击右上角「新增」添加第一个常用阵容主题。' : (
              <>试试别的关键词，或者{' '}
              <button className="text-tertiary underline underline-offset-2" onClick={onClearQuery}>清空搜索</button></>
            )}
          </p>
        </div>
      ) : (
        <div className="bg-surface-container-lowest rounded-xl border border-white/5 overflow-hidden pb-2">
          {filtered.map((item, groupIndex) => {
            const isCollapsed = collapsedIds.has(item.id)
            // 折叠时阵容行不进 DOM（数组置空 → 下面的 .map 渲染为空）—— 切到本页
            // 时不再一次性渲染全部阵容行。展开时才排序 + 计算公共前缀。
            // 组内每个阵容按时间降序：最近加/改的排最前。同一天用 id 降序兜底。
            const sortedTeams = isCollapsed
              ? []
              : [...item.teams].sort((a, b) => {
                  const t = b.updatedAt.localeCompare(a.updatedAt)
                  return t !== 0 ? t : b.id - a.id
                })
            const prefixLen = isCollapsed ? 0 : commonPrefixLen(sortedTeams.map(t => t.team))

            return (
              <div key={item.id} className={groupIndex > 0 ? 'border-t border-white/[0.04]' : ''}>
                <div
                  className="flex items-center gap-3 px-5 py-3 bg-gradient-to-r from-tertiary/[0.06] to-transparent cursor-pointer hover:from-tertiary/[0.12] transition-colors select-none"
                  onClick={e => {
                    if ((e.target as HTMLElement).closest('.header-actions')) return
                    toggleCollapse(item.id)
                  }}
                >
                  <span
                    className="material-symbols-outlined text-outline shrink-0 transition-transform duration-200"
                    style={{ fontSize: 18, transform: isCollapsed ? 'rotate(0deg)' : 'rotate(90deg)' }}
                  >chevron_right</span>
                  <span className="material-symbols-outlined text-tertiary shrink-0" style={{ fontSize: 16, fontVariationSettings: "'FILL' 1" }}>auto_awesome</span>
                  {/* 标题占满剩余宽度（顶掉原来的 flex-1 占位）；手机档把日期挪到标题下方 */}
                  <div className="flex-1 min-w-0">
                    <div className="text-[15px] font-bold tracking-tight text-tertiary truncate">
                      <Highlight text={item.title} query={query} />
                    </div>
                    {isPhone && (
                      <div className="mt-1 font-label text-[10px] uppercase tracking-widest text-outline">{formatHomeworkDay(item.updatedAt)}</div>
                    )}
                  </div>
                  {isPhone ? (
                    <GroupMoreMenu items={[
                      { icon: 'add', label: '新增阵容', tone: 'secondary', onClick: () => setAddTeamTarget(item) },
                      { icon: 'content_copy', label: '复制标题', tone: 'tertiary', onClick: () => copyWithFeedback(`cls-${item.id}`, item.title) },
                      { icon: 'edit', label: '编辑标题', onClick: () => setEditTitleGroup(item) },
                      { icon: 'delete', label: '删除整组', tone: 'danger', onClick: () => setDeleteGroup(item) },
                    ]} />
                  ) : (
                    <div className="header-actions flex items-center gap-1 shrink-0">
                      <span className="font-label text-[10px] uppercase tracking-widest text-outline mr-2">{formatHomeworkDay(item.updatedAt)}</span>
                      <button className="p-1.5 rounded-md hover:bg-surface-container-high transition-colors text-on-surface-variant hover:text-secondary" title="新增阵容" onClick={() => setAddTeamTarget(item)}>
                        <span className="material-symbols-outlined" style={{ fontSize: 16 }}>add</span>
                      </button>
                      <button
                        className={`p-1.5 rounded-md transition-colors ${copiedKey === `cls-${item.id}` ? 'text-secondary' : 'text-on-surface-variant hover:bg-surface-container-high'}`}
                        title="复制标题"
                        onClick={() => copyWithFeedback(`cls-${item.id}`, item.title)}
                      >
                        <span className="material-symbols-outlined" style={{ fontSize: 16 }}>{copiedKey === `cls-${item.id}` ? 'check' : 'content_copy'}</span>
                      </button>
                      <button className="p-1.5 rounded-md hover:bg-surface-container-high transition-colors text-on-surface-variant" title="编辑标题" onClick={() => setEditTitleGroup(item)}>
                        <span className="material-symbols-outlined" style={{ fontSize: 16 }}>edit</span>
                      </button>
                      <button className="p-1.5 rounded-md hover:bg-error/10 transition-colors text-on-surface-variant hover:text-error" title="删除整组" onClick={() => setDeleteGroup(item)}>
                        <span className="material-symbols-outlined" style={{ fontSize: 16 }}>delete</span>
                      </button>
                    </div>
                  )}
                </div>

                <div className={`collapse-body${isCollapsed ? ' collapsed' : ''}`}>
                  <div className="inner">
                    <div className="py-1">
                      {sortedTeams.map((t, idx) => {
                        // 阵容名 + 日期·队数抽出来，桌面网格行与手机堆叠行复用同一份。
                        const teamSpans = t.team.map((c, i) => (
                          <span key={i}>
                            <span className={i < prefixLen ? 'core' : 'rest'}>
                              <Highlight text={c} query={query} />
                            </span>
                            {i < t.team.length - 1 && <span className="sep">、</span>}
                          </span>
                        ))
                        const meta = <>{formatHomeworkDay(t.updatedAt)}<span className="text-outline-variant/40 mx-1.5">·</span>{t.team.length}/5</>
                        const menuItems = [
                          { icon: 'content_copy', label: '复制', tone: 'tertiary' as const, onClick: () => copyWithFeedback(`tm-${t.id}`, copyTeamText(t.team, t.notes)) },
                          { icon: 'edit', label: '编辑', tone: 'secondary' as const, onClick: () => setEditTeamTarget({ groupId: item.id, team: t, group: item }) },
                          { icon: 'delete', label: '删除', tone: 'danger' as const, onClick: () => setDeleteTeamTarget({ groupId: item.id, team: t }) },
                        ]
                        return isPhone ? (
                          // 手机端：阵容名换行铺满；日期·队数挪到下方；三个操作收进常驻「更多 ⋯」。
                          <div key={t.id} className="flex items-start gap-2.5 pl-3 pr-5 py-2 border-t border-white/[0.02] first:border-t-0">
                            <div className="idx" style={{ paddingTop: 3 }}>{String(idx + 1).padStart(2, '0')}</div>
                            <div className="flex-1 min-w-0">
                              <div className="atk-text wrap">{teamSpans}</div>
                              <NoteChipList notes={t.notes} query={query} />
                              <div className="mt-1 font-label text-[10px] uppercase tracking-widest text-outline/70">{meta}</div>
                            </div>
                            <GroupMoreMenu items={menuItems} />
                          </div>
                        ) : (
                          <div key={t.id} className="atk-row">
                            <div className="idx">{String(idx + 1).padStart(2, '0')}</div>
                            <div className="min-w-0">
                              <div className="atk-text">{teamSpans}</div>
                              <NoteChipList notes={t.notes} query={query} />
                            </div>
                            <div className="font-label text-[10px] uppercase tracking-widest text-outline/70 whitespace-nowrap">{meta}</div>
                            <div className="row-actions">
                              <button
                                className={`p-1.5 rounded transition-colors ${copiedKey === `tm-${t.id}` ? 'text-secondary' : 'text-on-surface-variant/50 hover:text-tertiary hover:bg-surface-container-high'}`}
                                title="复制阵容"
                                onClick={() => copyWithFeedback(`tm-${t.id}`, copyTeamText(t.team, t.notes))}
                              >
                                <span className="material-symbols-outlined" style={{ fontSize: 15 }}>{copiedKey === `tm-${t.id}` ? 'check' : 'content_copy'}</span>
                              </button>
                              <button className="p-1.5 rounded text-on-surface-variant/50 hover:text-secondary hover:bg-surface-container-high transition-colors" title="编辑" onClick={() => setEditTeamTarget({ groupId: item.id, team: t, group: item })}>
                                <span className="material-symbols-outlined" style={{ fontSize: 15 }}>edit</span>
                              </button>
                              <button className="p-1.5 rounded text-on-surface-variant/50 hover:text-error hover:bg-error/10 transition-colors" title="删除该条" onClick={() => setDeleteTeamTarget({ groupId: item.id, team: t })}>
                                <span className="material-symbols-outlined" style={{ fontSize: 15 }}>delete</span>
                              </button>
                            </div>
                          </div>
                        )
                      })}
                    </div>
                  </div>
                </div>
              </div>
            )
          })}
        </div>
      )}

      {/* Modals */}
      {isAddOpen && (
        <AddClassicModal
          titleInput={titleInput} teamInput={teamInput}
          setTitleInput={setTitleInput} setTeamInput={setTeamInput}
          onClose={() => setIsAddOpen(false)} onSave={handleAdd}
        />
      )}
      {editTitleGroup && (
        <EditTitleModal group={editTitleGroup} onClose={() => setEditTitleGroup(null)} onSave={handleEditTitle} />
      )}
      {editTeamTarget && (
        <EditTeamModal team={editTeamTarget.team} group={editTeamTarget.group} onClose={() => setEditTeamTarget(null)} onSave={handleEditTeam} />
      )}
      {deleteGroup && (
        <DeleteClassicModal group={deleteGroup} onClose={() => setDeleteGroup(null)} onConfirm={handleDelete} />
      )}
      {deleteTeamTarget && (
        <DeleteTeamModal team={deleteTeamTarget.team} onClose={() => setDeleteTeamTarget(null)} onConfirm={handleDeleteTeam} />
      )}
      {addTeamTarget && (
        <AddTeamModal group={addTeamTarget} onClose={() => setAddTeamTarget(null)} onSave={handleAddTeam} />
      )}
    </div>
  )
})

export default ClassicView
