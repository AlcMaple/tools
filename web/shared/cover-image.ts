export const COVER_IMAGE_TYPES = ['image/png', 'image/jpeg', 'image/webp', 'image/gif'] as const
export const COVER_IMAGE_MAX_BYTES = 4 * 1024 * 1024

export function sniffCoverMime(bytes: Uint8Array): (typeof COVER_IMAGE_TYPES)[number] | '' {
  const at = (offset: number, ...signature: number[]): boolean => signature.every((byte, i) => bytes[offset + i] === byte)
  if (at(0, 0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a)) return 'image/png'
  if (at(0, 0xff, 0xd8, 0xff)) return 'image/jpeg'
  if (at(0, 0x47, 0x49, 0x46, 0x38) && (at(4, 0x37, 0x61) || at(4, 0x39, 0x61))) return 'image/gif'
  if (at(0, 0x52, 0x49, 0x46, 0x46) && at(8, 0x57, 0x45, 0x42, 0x50)) return 'image/webp'
  return ''
}

export function bgmDisplayPath(path: string): string {
  return path.startsWith('/pic/') ? '/r/400' + path : path
}
