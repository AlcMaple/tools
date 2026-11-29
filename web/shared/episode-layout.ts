export interface SpecialEpisode {
  sort: number | null
  title: string
}

export interface EpisodeLayout {
  main: number
  specials: SpecialEpisode[]
}

export interface EpisodeDetail {
  sort: number | null
  name: string
  nameCn: string
  airdate: string
  duration: string
}

export interface EpisodeDetails {
  main: EpisodeDetail[]
  specials: EpisodeDetail[]
}

// 手帐进度和神回备注一直按连续整数保存；Bangumi 的 SP 却可能从 1 重新编号，甚至有小数话
export function specialAt(layout: EpisodeLayout | undefined, position: number): SpecialEpisode | undefined {
  return layout?.specials[position - layout.main - 1]
}

export function episodeLabel(layout: EpisodeLayout | undefined, position: number): string {
  const special = specialAt(layout, position)
  return special && layout ? `SP ${special.sort ?? position - layout.main}` : `EP ${position}`
}

export function episodeChapter(position: number, layout?: EpisodeLayout, details?: EpisodeDetails) {
  const special = specialAt(layout, position)
  const index = special && layout ? position - layout.main - 1 : position - 1
  // 周档换版时，旧手帐分组与新索引不合，不能把另一集的标题贴到这里。
  const row = special ? details?.specials[index] : details?.main[index]
  const detail = (!layout || details?.main.length === layout.main) && (!special || special.sort === row?.sort) ? row : undefined
  const sort = special ? special.sort ?? index + 1 : detail?.sort ?? position
  return { position, special, detail, sort, label: `${special ? 'SP' : 'EP'} ${sort}` }
}
