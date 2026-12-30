import { createContext, useContext, useEffect, useState } from "react"
import { MediaError, type Asset, type MediaClient, type Preset } from "./media-api"

export const MediaContext = createContext<MediaClient | null>(null)

export function useMedia() {
  const media = useContext(MediaContext)
  if (!media) throw new Error("Missing media session")
  return media
}

export function usePrivatePreview({ id, mime_type, version }: Asset, preset?: Preset) {
  const media = useMedia()
  const key = JSON.stringify([id, version, preset])
  const [preview, setPreview] = useState<{ key: string, url?: string, error?: string }>()

  useEffect(() => {
    setPreview(undefined)
    const controller = new AbortController()
    let url: string | undefined
    function dispose() {
      controller.abort()
      if (url) URL.revokeObjectURL(url)
      url = undefined
    }
    media.signal.addEventListener("abort", dispose, { once: true })
    media.fetchContent(id, mime_type, controller.signal, preset).then(blob => {
      if (controller.signal.aborted || media.signal.aborted) return
      url = URL.createObjectURL(blob)
      setPreview({ key, url })
    }).catch(err => {
      if (controller.signal.aborted || media.signal.aborted) return
      setPreview({ key, error: err instanceof MediaError ? err.message : "Could not load preview." })
    })
    return () => {
      media.signal.removeEventListener("abort", dispose)
      dispose()
    }
  }, [media, id, mime_type, key, preset])
  return preview?.key === key ? preview : undefined
}

export function VariantImage({ asset, preset, alt }: { asset: Asset, preset: Preset, alt: string }) {
  const preview = usePrivatePreview(asset, preset)
  if (!preview) return <span role="status">Loading preview…</span>
  if (preview.error) return <span className="media-muted">{preview.error}</span>
  return <img className="variant-image" src={preview.url} alt={alt} />
}
