// 同一份本地封面文件的写入 / 删除必须串行。否则导入提交后发起的异步 unlink 可能晚于
// 用户紧接着上传的新文件完成，最终把刚上传的字节删掉。删除真正执行前再看一次 DB：
// cover_mime 已恢复说明新的本地封面已经生效，这次旧孤儿清理就应作废。
const coverFileTails = new Map<string, Promise<void>>()

export async function withCoverFileLock<T>(uid: number, bgmId: number, run: () => Promise<T>): Promise<T> {
  const key = `${uid}:${bgmId}`
  const previous = coverFileTails.get(key) ?? Promise.resolve()
  const operation = previous.then(run, run)
  const tail = operation.then(
    () => undefined,
    () => undefined,
  )
  coverFileTails.set(key, tail)
  void tail.then(() => {
    if (coverFileTails.get(key) === tail) coverFileTails.delete(key)
  })
  return operation
}

export function hasActiveCoverWrite(id: number) {
  for (const key of coverFileTails.keys()) if (key.endsWith(':' + id)) return true
  return false
}
