import { useEffect, useRef, useState } from "react"
import type { Asset, Preset, Variant } from "./media-api"
import { useMedia, VariantImage } from "./media-preview"

export type Point = { x: number, y: number }

export function savedPoint(asset: Asset): Point {
  return { x: asset.focal_x ?? 0.5, y: asset.focal_y ?? 0.5 }
}

function normalized(value: number) {
  return Math.max(0, Math.min(1, Math.round(value * 10000) / 10000))
}

// Match the native crop box using the oriented image and resolved output dimensions.
// The server supplies the encoded variant once the new focal point is saved.
function LiveCrop({ image, variant, point }: {
  image: HTMLImageElement
  variant: Variant
  point: Point
}) {
  const canvas = useRef<HTMLCanvasElement>(null)
  const { width, height, fit } = variant
  useEffect(() => {
    const w = image.naturalWidth
    const h = image.naturalHeight
    const scale = Math.min(w / width, h / height)
    const cw = fit === "cover" ? Math.round(scale * width) : fit === "crop" ? width : w
    const ch = fit === "cover" ? Math.round(scale * height) : fit === "crop" ? height : h
    const left = Math.max(0, Math.min(w - cw, Math.round(point.x * w - cw / 2)))
    const top = Math.max(0, Math.min(h - ch, Math.round(point.y * h - ch / 2)))
    canvas.current?.getContext("2d")?.drawImage(image, left, top, cw, ch, 0, 0, width, height)
  }, [image, point, fit, width, height])
  return <canvas ref={canvas} width={width} height={height} role="img"
    aria-label={`Live ${variant.preset} preview`} className="variant-image" />
}

export function FocalEditor({ asset, url, point, preset, onPreset, change, disabled }: {
  asset: Asset
  url: string
  preset: Preset
  onPreset: (preset: Preset) => void
  point: Point
  change: (point: Point) => void
  disabled: boolean
}) {
  const media = useMedia()
  const [image, setImage] = useState<HTMLImageElement>()
  const [variants, setVariants] = useState<Variant[]>()
  const [error, setError] = useState("")
  const variant = variants?.find(v => v.preset === preset)
  const modified = point.x !== asset.focal_x || point.y !== asset.focal_y
  const position = `X ${Math.round(point.x * 100)}%, Y ${Math.round(point.y * 100)}%`

  useEffect(() => {
    const controller = new AbortController()
    media.getVariants(asset.id, controller.signal).then(result => {
      if (controller.signal.aborted) return
      if (result.source_version !== asset.version) setError("Asset changed. Refresh Media to load current crops.")
      else setVariants(result.variants)
    }).catch(() => {
      if (!controller.signal.aborted) setError("Variants unavailable. Check this image and refresh Media.")
    })
    return () => controller.abort()
  }, [media, asset.id, asset.version])

  function drag(e: React.PointerEvent<HTMLButtonElement>) {
    const rect = e.currentTarget.getBoundingClientRect()
    change({ x: normalized((e.clientX - rect.left) / rect.width), y: normalized((e.clientY - rect.top) / rect.height) })
  }

  return <div className="focal-editor">
    <strong>Focal point</strong>
    <p id="focal-help">Drag or use arrow keys to move by 1%. Press Enter to center. Saving changes crops for all uses, including live Entries.</p>
    <div className="media-preview-stage">
      <button type="button" className="focal-target" disabled={disabled || !image} aria-label="Adjust focal point"
        style={image ? { width: `min(100%, ${16 * image.naturalWidth / image.naturalHeight}rem)` } : undefined}
        aria-describedby="focal-help focal-position"
        onPointerDown={e => {
          if (disabled || !e.isPrimary || e.button !== 0 || !image) return
          e.currentTarget.setPointerCapture(e.pointerId)
          drag(e)
        }}
        onPointerMove={e => { if (!disabled && e.currentTarget.hasPointerCapture(e.pointerId)) drag(e) }}
        onClick={e => { if (e.detail === 0) change({ x: 0.5, y: 0.5 }) }}
        onKeyDown={e => {
          const dx = Number(e.key === "ArrowRight") - Number(e.key === "ArrowLeft")
          const dy = Number(e.key === "ArrowDown") - Number(e.key === "ArrowUp")
          if (!dx && !dy) return
          e.preventDefault()
          change({ x: normalized(point.x + dx / 100), y: normalized(point.y + dy / 100) })
        }}>
        <img src={url} alt={asset.alt_text || asset.filename} draggable={false} className="media-preview-image"
          onLoad={e => setImage(e.currentTarget)} onError={() => setError("Original image could not be decoded.")} />
        {image && <span style={{ left: point.x * 100 + "%", top: point.y * 100 + "%" }} />}
      </button>
    </div>
    <output id="focal-position">{position}</output>
    {error ? <p role="alert">{error}</p> : !variant ? <p role="status">Loading variants…</p> : <>
      <label>Preview variant
        <select value={preset} onChange={e => onPreset(e.target.value as Preset)}>
          {variants?.map(v => <option key={v.preset} value={v.preset}>{v.preset} · {v.width} × {v.height}</option>)}
        </select>
      </label>
      {modified && image ? <LiveCrop image={image} variant={variant} point={point} /> :
        <VariantImage asset={asset} preset={preset} alt={`Saved ${preset} preview`} />}
    </>}
  </div>
}
