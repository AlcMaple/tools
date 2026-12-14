export interface NamedFile { url: string; name: string }

export function namedFile(title: string, episode: number, url: string, quality = ''): NamedFile {
  const clean = (s: string, limit: number) => Array.from(s.normalize('NFC')
    .replace(/[\\/:*?"<>|\p{Cc}\p{Cf}]/gu, ' ').replace(/\s+/g, ' ').trim().replace(/^\.+/, '')).slice(0, limit).join('')
  const ext = new URL(url).pathname.match(/\.(mp4|mkv|webm|mov|m4v|avi|ts|flv|zip|rar|7z)$/i)?.[1] ?? 'mp4'
  const label = clean(quality, 12)
  return { url, name: (clean(title, 40) || '番剧') + ' - 第' + String(episode).padStart(2, '0') + '集' + (label ? ' [' + label + ']' : '') + '.' + ext }
}

export function ariaList(files: NamedFile[]): string {
  return files.map(({ url, name }) => new URL(url).href + '\n  out=' + name + '\n  max-tries=1\n').join('')
}
