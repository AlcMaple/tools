import { useState, type ImgHTMLAttributes } from 'react'

type Props = ImgHTMLAttributes<HTMLImageElement> & { src: string }

export function CoverImage({ src, className, alt, ...props }: Props) {
  const [failed, setFailed] = useState('')
  if (!src || failed === src) {
    return <span className={className === 'cover-img' ? 'cover-ph' : className}
      style={{ display: 'grid', placeItems: 'center' }} aria-label="暂无封面" role="img">☆</span>
  }
  return <img key={src} {...props} className={className} src={src} alt="" aria-label={alt || undefined}
    onLoad={() => setFailed('')} onError={() => setFailed(src)} />
}
