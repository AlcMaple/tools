import { useEffect, useState } from 'react'
import { detailFields, type MetadataGap, type Daily, type Operations } from '../shared/operations'
import { auth } from './auth'
import { BackfillDetails, backfillView, failureText, time, timestamp, type BackfillView } from './BackfillDetails'
import './operations.css'

function coverDay(row: Daily) {
  return '新增 ' + row.added + ' 张' + (row.noPoster ? '，BGM 暂无封面 ' + row.noPoster + ' 次' : '') + '，失败 ' + row.failed + ' 次'
}

const outcomes = { updated: '更新成功', partial: '部分放送时间未更新', fallback: '上游返回空数据，沿用旧周历', failed: '刷新失败' }
const triggers = { force: '强制刷新', expired: '缓存到期', empty: '首次获取' }

const backupStage = { collect:'采集快照', verify:'压缩包校验', publish:'保存文件', cleanup:'清理旧备份', mark:'写入成功标记', done:'压缩包校验通过，已保存' }
const backupResult = { success:'已完成', failed:'失败', running:'执行中', unknown:'未收到结束记录' }
const seasonResult = { finished:'本轮完成', running:'补录中', paused:'已暂停', interrupted:'进度待确认', failed:'补录失败' }
const reasons = { limited:'上游限流', blocked:'请求被拒绝', upstream:'上游服务异常', timeout:'请求超时', other:'处理异常' }
const size = (n: number) => (n/1048576).toFixed(1)+' MiB'
const elapsed = (ms: number) => ms < 60000 ? (ms/1000).toFixed(1)+' 秒' : Math.floor(ms/60000)+' 分 '+Math.floor(ms%60000/1000)+' 秒'

function repeat(n?:number) { return n && n>1 ? ' · 连续 '+n+' 次' : '' }
function lastFailure(row: Daily) {
  const cause = row.lastCode ? failureText(row.lastCode) : row.reason && reasons[row.reason]
  return cause ? ' · 最后一次失败：' + cause : ''
}

type RepairControls = { owner:number; refresh:()=>void }

function GapCheck({owner,refresh}:RepairControls) {
  const [rows,setRows] = useState<MetadataGap[]>()
  const [busy,setBusy] = useState('')
  const [query,setQuery] = useState('')
  const [limit,setLimit] = useState(5)
  const [message,setMessage] = useState('')
  async function act(row?:MetadataGap) {
    setBusy(row?.key ?? 'scan')
    setMessage('')
    try {
      if (!row) {
        setRows(await auth.metadataGaps(owner))
        setQuery('')
        setLimit(5)
        return
      }
      const result = await auth.repairMetadata(owner,row)
      const outcome = result.stale ? '记录已变化或正在补全，请重新检查' :
        result.errorCode ? failureText(result.errorCode) :
        result.fields?.length ? '已补全' + result.fields.map(f=>detailFields[f]).join('、') : '已查询，未获得新资料'
      setMessage('BGM #' + row.bgmId + ' · ' + outcome)
      if (!result.errorCode) setRows(list=>list?.filter(item=>item.key!==row.key))
      refresh()
    } catch (error) {
      setMessage(error instanceof Error ? error.message : '检查或补全失败，请核对后台任务记录')
    } finally { setBusy('') }
  }
  const matches = rows?.filter(r=>(r.title+' '+r.bgmId).toLowerCase().includes(query.trim().toLowerCase())) ?? []
  return <div className="ops-gaps">
    <div className="ops-heading"><strong>当前缺项{rows && ' · '+rows.length+' 条'}</strong>
      <button type="button" className="btn btn-sm btn-ghost" disabled={!!busy} onClick={()=>void act()}>{busy==='scan'?'检查中…':'检查缺项'}</button>
    </div>
    {message && <p role="status">{message}</p>}
    {rows && !rows.length && <p>当前没有待补全的追番资料</p>}
    {rows && (rows.length>5 || query) && <input className="ops-find" type="search" aria-label="搜索当前缺项" placeholder="番名或 BGM 编号" value={query}
      onChange={e=>{setQuery(e.target.value);setLimit(5)}}/>}
    {!!rows?.length && !matches.length && <p>没有匹配的缺项</p>}
    {!!matches.length && <ol className="ops-issues">{matches.slice(0,limit).map(row=><li key={row.key}>
      <div className="ops-heading"><strong>{row.title} BGM #{row.bgmId}</strong>
        <button type="button" className="btn btn-sm btn-ghost" disabled={!!busy} onClick={()=>void act(row)}>{busy===row.key?'补全中…':'补全此条'}</button>
      </div>
      {row.traced?'有失败明细':'当前缺项'} · 缺{row.fields.map(f=>detailFields[f]).join('、')}
    </li>)}</ol>}
    {matches.length>limit && <button className="btn btn-sm btn-ghost" type="button" onClick={()=>setLimit(n=>n+5)}>显示更多</button>}
  </div>
}

function Task({recent,review,repair,title,status,summary,note,rows,alert=false,progress,diagnostics,at}:{
  recent:number; review?:RepairControls; repair?:RepairControls; title:string; status:string; summary:string | string[]; note:string; rows:string[]; alert?:boolean; progress?:number
  diagnostics?: BackfillView; at?: number
}) {
  const [message,setMessage] = useState('')
  const [manual,setManual] = useState(false)
  const heading = diagnostics?.items.length ? '失败跟进' : '历史记录'
  const text = [title+' · '+status, at && '截至 '+timestamp(at)+'（北京时间）',
    Array.isArray(summary) ? summary.join(' · ') : summary, note,
    ...(diagnostics ? ['【'+heading+'】', ...diagnostics.lines, rows.length && '【按日汇总】'] : []), ...rows].filter(Boolean).join('\n')
  useEffect(()=>{
    if (!message) return
    const timer=setTimeout(()=>setMessage(''),2200)
    return ()=>clearTimeout(timer)
  },[message])
  async function copy(){
    try {
      await navigator.clipboard.writeText(text)
      setManual(false)
      setMessage('已复制')
    } catch { setManual(true); setMessage('请手动复制') }
  }
  const action = <div className="ops-copy">
    <button className="btn btn-sm btn-ghost" type="button" onClick={copy}>复制任务摘要</button>
    <span role="status">{message}</span>
  </div>
  const history = rows.map((row,i)=><p key={i}>{row}</p>)
  return <details className="ops-item" data-task={title} data-recent={recent} data-alert={alert}>
    <summary>
      <strong>{title}</strong><span>{status}</span>
      {Array.isArray(summary) ? <small className="ops-metrics">{summary.map(part => <span key={part}>{part}</span>)}</small> : <small>{summary}</small>}
      {progress !== undefined && <progress aria-label={title} value={progress} max={100}/>}
      <small>{recent ? '最近活动 '+time(recent)+' · ' : ''}{note}</small>
      {!!diagnostics?.counts.length && <small className="ops-counts">
        近期失败{diagnostics.counts.map(c => <span key={c.kind} data-kind={c.kind}>{c.text}</span>)}
      </small>}
    </summary>
    <div className="ops-detail">
      {diagnostics ? <>
        <div className="ops-heading"><strong>{heading}</strong>{action}</div>
        <BackfillDetails review={review} view={diagnostics} />
        {!diagnostics.items.length ? history : rows.length > 0 && <details className="ops-days">
          <summary>按日汇总</summary>{history}
        </details>}
      </> : <>{rows.length ? history : <p>暂无执行记录</p>}{action}</>}
      {repair && <GapCheck {...repair} />}
      {manual && <textarea readOnly className="ops-manual" aria-label="任务摘要" value={text} onFocus={event => event.target.select()} autoFocus />}
    </div>
  </details>
}

function Overview({data,...repair}: {data:Operations} & RepairControls) {
  const {calendar,runs,seasons,index,indexRuns,covers,coverDays,metadata,backups,at} = data
  const latest = runs[0]
  const batch = seasons?.runs[0]
  const done = seasons ? seasons.saved+seasons.empty : 0
  const pending = seasons && seasons.total-done
  const backup = backups?.[0]
  const success = backups?.find(b=>b.result==='success')
  const late = !!success && at-success.at-success.duration>26*3600000
  const day = Math.floor((at+28800000)/86400000)*86400000-28800000
  const today = coverDays.find(r=>r.at===day)
  const details = metadata.find(r=>r.at===day)
  const warning = latest && latest.result !== 'updated' ? outcomes[latest.result] : calendar?.warning ? outcomes.partial : ''
  const indexRun = indexRuns[0]
  const failedIndex = indexRun?.result==='failed' && indexRun.at>=index.builtAt
  const seasonState = !seasons ? '进度未知' : seasons.guarded ?
    batch?.result==='running' ? '补录中' : batch?.result==='paused' ? '已暂停' : '待确认'
    : !pending ? '已完成' : seasons.done ? '进度待核对' : '等待调度'
  const end = (run?:{at:number;duration:number}) => run ? run.at+run.duration : 0
  const activity = (kind:'metadata'|'covers', days:Daily[]) => Math.max(0,...days.map(d=>d.last),
    ...(data.issues?.[kind].items ?? []).map(r=>Math.max(r.confirmedAt ?? 0,r.followup?.at ?? r.lastAt)))
  const tasks = [
    <Task key="当季周历" recent={Math.max(calendar?.updated ?? 0,...runs.map(end))} title="当季周历" status={data.refreshing?'更新中':warning || (!calendar?'等待首次访问':calendar.expires<=at?'待刷新':'缓存有效')} alert={!!warning}
      summary={calendar ? time(calendar.updated)+' 更新 · 收录 '+calendar.count+' 部'+(latest?.added!=null?'，新增 '+latest.added+' 部':'') : '尚未生成周历'}
      note={calendar && calendar.expires>at ? time(calendar.expires)+' 到期，下次访问时更新' : '访问周历或补全追番资料时按需更新'}
      rows={runs.map(r=>[time(r.at),r.source==='tracks'?'追番补全':'周历请求',triggers[r.trigger],outcomes[r.result],r.reason && reasons[r.reason],r.count!==null && r.count+' 部',elapsed(r.duration)].filter(Boolean).join(' · ')+repeat(r.repeats))}/>,
    <Task key="历史季度补录" recent={Math.max(0,...(seasons?.runs ?? []).map(end))} title="历史季度补录" status={seasonState} alert={['已暂停','待确认','进度待核对','进度未知'].includes(seasonState)}
      summary={seasons ? '1963–2012 年已处理 '+done+' / '+seasons.total+' 季，含 '+seasons.empty+' 个空季' : '未能读取补录进度'}
      progress={seasons ? done/seasons.total*100 : undefined}
      note={!seasons?'请检查季度目录':seasons.guarded && batch ? batch.key+' · '+(batch.reason ? reasons[batch.reason]+'，已保留进度' : '最近进度 '+time(batch.at+batch.duration)) :
        seasons.done && pending ? '完成标记与季度文件不一致' : seasons.guarded ? '存在保护标记，需核对运行状态' : pending ? '计划每两小时第 43 分钟检查缺失季度' : '早期季度已处理完毕'}
      rows={seasons?.runs.map(r=>[time(r.at),r.source==='warm'?'手动预热':'批量补录',seasonResult[r.result],r.key,'本轮处理 '+r.completed+' 季',r.reason && reasons[r.reason],elapsed(r.duration)].filter(Boolean).join(' · ')+repeat(r.repeats)) ?? []}/>,
    <Task key="BGM 番剧索引" recent={Math.max(index.builtAt,...indexRuns.map(end))} title="BGM 番剧索引" status={failedIndex?'上次更新失败':index.ready?'可用':'暂无索引'} alert={failedIndex || !index.ready}
      summary={index.ready ? time(index.builtAt)+' 构建 · 共 '+index.count.toLocaleString()+' 部'+(indexRun?.result==='finished'?'，新增 '+indexRun.added+' 部':'') : '尚未读取到有效索引'}
      note="计划每周四北京时间 13:00 更新，含番库别名和标签"
      rows={indexRuns.map(r=>time(r.at)+' · '+(r.result==='finished'?'新增 '+r.added+' 部，共 '+r.count+' 部':'失败 · '+reasons[r.reason ?? 'other'])+' · '+elapsed(r.duration)+repeat(r.repeats))}/>,
    <Task review={repair} key="番库封面补全" recent={Math.max(covers.checked ?? 0,activity('covers',coverDays))} title="番库封面补全" status={{disabled:'已停用',running:'补全中',paused:'已暂停',scheduled:'等待检查',idle:'暂无调度'}[covers.state]} alert={covers.state==='paused'}
      at={at} diagnostics={backfillView(data.issues?.covers, coverDays, at, covers.state === 'disabled')}
      summary={['已收录 '+covers.count.toLocaleString()+' 张'+(covers.unchecked!==null?' · 待首次检查 '+covers.unchecked+' 部':''),
        ...(today ? ['今日'+coverDay(today)] : [])]}
      note={covers.next?'下一轮番库检查预计在 '+time(covers.next):'最近检查：'+time(covers.checked)}
      rows={coverDays.map(r=>time(r.last)+' · 当日'+coverDay(r)+lastFailure(r))}/>,
    <Task key="追番资料补全" recent={activity('metadata',metadata)} title="追番资料补全" repair={repair} status="按需补全" at={at} diagnostics={backfillView(data.issues?.metadata, metadata, at, false, true)}
      summary={details?['今日补全 '+details.added+' 条，失败 '+details.failed+' 次','含别名 '+details.aliases+' 条、标签 '+details.tags+' 条']:'今天暂无补全记录'}
      note="读取、添加或导入追番时触发"
      rows={metadata.map(r=>time(r.last)+' · 当日补全 '+r.added+' 条 · 别名 '+r.aliases+' · 标签 '+r.tags+' · 失败 '+r.failed+' 次'+lastFailure(r))}/>,
    <Task key="服务器自动备份" recent={Math.max(0,...(backups ?? []).map(end))} title="服务器自动备份" status={!backups?'读取失败':!backup?'暂无记录':backup.result==='success' && late?'超过 26 小时未更新':backupResult[backup.result]}
      alert={!backups || late || backup?.result==='failed'}
      summary={backup?.result==='failed'?time(backup.at)+' · '+backupStage[backup.stage]+'失败'+repeat(backup.repeats):success?time(success.at+success.duration)+' 完成 · '+size(success.bytes)+' · '+elapsed(success.duration):'尚未收到机内备份结果'}
      note="计划每天北京时间 12:00 执行"
      rows={backups?.map(r=>[time(r.at),backupResult[r.result],backupStage[r.stage],r.bytes>0 && size(r.bytes),elapsed(r.duration)].filter(Boolean).join(' · ')+repeat(r.repeats)) ?? []}/>
  ]
  return <div className="ops-tasks">{tasks.sort((a,b)=>b.props.recent-a.props.recent)}</div>
}

export function OperationsCenter({owner}:{owner:number}) {
  const [data,setData] = useState<Operations>()
  const [error,setError] = useState('')
  const [attempt,setAttempt] = useState(0)
  const [loading,setLoading] = useState(true)
  useEffect(() => {
    const controller = new AbortController()
    void auth.operations(controller.signal).then(result => {
      if (!controller.signal.aborted) setData(result)
    }).catch(reason => {
      if (controller.signal.aborted) return
      setData(undefined)
      setError(reason instanceof Error ? reason.message : '运行状态读取失败')
    }).finally(() => { if (!controller.signal.aborted) setLoading(false) })
    return () => controller.abort()
  },[attempt])
  return <section aria-label="后台任务" className="mt16">
    <div className="spread">
      <span className="small muted" role="status">{loading ? '正在读取…' : data ? '北京时间 '+time(data.at)+' 更新' : error}</span>
      <button className="btn btn-sm btn-ghost" type="button" disabled={loading} onClick={() => { setLoading(true); setAttempt(a=>a+1) }}>刷新</button>
    </div>
    {data && <Overview data={data} owner={owner} refresh={()=>setAttempt(a=>a+1)} />}
  </section>
}
