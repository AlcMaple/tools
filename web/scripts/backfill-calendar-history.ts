// 往期周历定时补录入口 —— 与 warm:seasons 共用同一套串行节奏（页间 2.5s / 季间 10s / 超时 30s），
// 仅范围默认限定在 1963–2012 早期季度，补齐后写 .history-done 自动停用。
import { runSeasonBackfill } from './season-backfill'

void runSeasonBackfill({ defaultScope: 'early', failWhenPaused: false })
