// 正数保持现有目录、章节和播放入口兼容；周档禁止占用本地号段
export const ARCHIVE_START = 8_000_000_000_000_000
export const isArchiveId = (id: number) => Number.isSafeInteger(id) && id >= ARCHIVE_START
