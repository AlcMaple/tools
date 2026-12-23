// 往期周历预热 —— 部署后跑一次，按统一节奏把 2013+ 与 1963–2012 还没存过的季度连续补齐：
//   npm run warm:seasons                                  # 补齐全部缺失季度（页间 2.5s、季间 10s、超时 30s）
//   npm run warm:seasons -- --limit 5                     # 只翻前 5 个，试试水
//   npm run warm:seasons -- --dry-run                     # 只列清单与暂停状态，不发请求
//   npm run warm:seasons -- --early-only                  # 只补 1963–2012
//   npm run warm:seasons -- --modern-only                 # 只补 2013+
//   npm run warm:seasons -- --resume                      # 确认原因解除后清除暂停标记并继续
//   npm run warm:seasons -- --page-gap 3000 --season-gap 15000 --timeout 40000
//
// 宁可慢也不要被 BGM 限流：串行；页与页、季与季之间停顿并带 ±15% 抖动；
// 任何一次失败（429 / 403 / 5xx / 超时）立刻保留暂停标记并停下，不自动重试。
// 已补好的季度永久落盘不覆盖，逐页进度保存在 .history-progress，下次从断点继续。
import { runSeasonBackfill } from './season-backfill'

void runSeasonBackfill({ defaultScope: 'all', failWhenPaused: true })
