import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react"
import { createPortal } from "react-dom"
import { FileText, Images } from "lucide-react"
import {
  buildBreadcrumbs, inferMimeType, isImageMime, MediaError, mimeBadge, PRESETS, SAFE_MIMES,
  type Asset, type AssetPage, type AssetRef, type Folder, type Preset, type SafeMime,
} from "./media-api"
import { useMedia, VariantImage } from "./media-preview"
import type { AssetConstraints } from "./schemas-api"

export const imageTypes = SAFE_MIMES.filter(isImageMime)
const limit = 12

function MediaPicker({ allowed, select, cancel }: {
  allowed: readonly SafeMime[]
  select: (asset: Asset) => void
  cancel: () => void
}) {
  const media = useMedia()
  const dialog = useRef<HTMLDialogElement>(null)
  const upload = useRef<AbortController | null>(null)
  const [folders, setFolders] = useState<Folder[]>()
  const folderLabels = useMemo(() => {
    const byId = new Map(folders?.map(f => [f.id, f]))
    return folders?.map(f => ({
      id: f.id,
      label: buildBreadcrumbs(f.id, byId).map(crumb => crumb.name).join(" / "),
    }))
  }, [folders])
  const [folder, setFolder] = useState("")
  const [query, setQuery] = useState("")
  const [offset, setOffset] = useState(0)
  const [page, setPage] = useState<AssetPage>()
  const [error, setError] = useState("")
  const [uploadError, setUploadError] = useState("")
  const [progress, setProgress] = useState<number>()
  const uploading = progress !== undefined
  const [retry, setRetry] = useState(0)

  useLayoutEffect(() => {
    const modal = dialog.current!
    modal.showModal()
    return () => {
      upload.current?.abort()
      modal.close()
    }
  }, [])

  useEffect(() => {
    const controller = new AbortController()
    setError("")
    media.listAllFolders(controller.signal).then(result => {
      if (!controller.signal.aborted) {
        setFolders(result)
        setFolder(result[0]?.id ?? "")
      }
    }).catch(err => {
      if (!controller.signal.aborted) setError(err instanceof MediaError ? err.message : "Could not load folders.")
    })
    return () => controller.abort()
  }, [media, retry])

  useEffect(() => {
    if (!folder) return
    const controller = new AbortController()
    setPage(undefined)
    setError("")
    const timer = window.setTimeout(() => {
      media.listAssets({ folder_id: folder, q: query, limit, offset }, controller.signal).then(result => {
        if (!controller.signal.aborted) setPage(result)
      }).catch(err => {
        if (!controller.signal.aborted) setError(err instanceof MediaError ? err.message : "Could not load assets.")
      })
    }, query ? 200 : 0)
    return () => {
      clearTimeout(timer)
      controller.abort()
    }
  }, [media, folder, query, offset])

  async function uploadFile(file: File) {
    setUploadError("")
    const mime = inferMimeType(file)
    if (!allowed.some(type => type === mime)) {
      setUploadError("Choose a file of an allowed type.")
      return
    }
    const controller = new AbortController()
    upload.current = controller
    setProgress(0)
    try {
      const asset = await media.uploadAsset({
        folder_id: folder, file, signal: controller.signal,
        onProgress: (loaded, total) => setProgress(total > 0 ? Math.round(100 * loaded / total) : 0),
      })
      if (!controller.signal.aborted && allowed.includes(asset.mime_type)) select(asset)
    } catch (err) {
      if (!controller.signal.aborted) setUploadError(err instanceof MediaError ? err.message : "Upload failed. Try again.")
    } finally {
      if (!controller.signal.aborted) setProgress(undefined)
    }
  }

  const items = page?.items.filter(asset => allowed.includes(asset.mime_type)) ?? []
  return createPortal(<dialog ref={dialog} className="media-dialog media-picker" aria-label="Select media"
    onKeyDown={e => e.stopPropagation()} onCancel={e => { e.preventDefault(); cancel() }}>
    <div className="media-inspector-head">
      <h2>Select media</h2>
      <button type="button" className="media-small-btn" onClick={cancel}>Cancel</button>
    </div>
    <p>Allowed types · {allowed.map(mimeBadge).join(", ")}</p>
    {error ? <div role="alert" className="media-alert">{error}
      <button type="button" onClick={() => {
        setFolder("")
        setFolders(undefined)
        setPage(undefined)
        setOffset(0)
        setRetry(v => v + 1)
      }}>Reload folders</button>
    </div> : !folders ? <p role="status">Loading folders…</p> : !folder ?
      <p role="status">No accessible folders. Create one in Media or ask for Manage media access.</p> :
      <>
        <label>Folder
          <select value={folder} disabled={uploading} onChange={e => {
            setFolder(e.target.value)
            setOffset(0)
            setUploadError("")
          }}>
            {folderLabels?.map(f => <option key={f.id} value={f.id}>{f.label}</option>)}
          </select>
        </label>
        <label>Search media
          <input type="search" value={query} disabled={uploading}
            onChange={e => { setQuery(e.target.value); setOffset(0) }} />
        </label>
        <label>Upload and select
          <input type="file" accept={allowed.join(",")} disabled={uploading}
            onChange={e => {
              const file = e.target.files?.[0]
              e.target.value = ""
              if (file) void uploadFile(file)
            }} />
        </label>
        {uploadError && <p role="alert">{uploadError}</p>}
        {uploading && <p role="status">Uploading {progress}% · Cancel to stop.</p>}
        {!page ? <p role="status">Loading media…</p> :
          <>
            {!items.length && <p role="status">No matching media on this page.</p>}
            <div className="picker-grid">
              {items.map(asset => <button type="button" key={asset.id} disabled={uploading}
                aria-label={asset.filename} onClick={() => select(asset)}>
                {isImageMime(asset.mime_type) ? <VariantImage asset={asset} preset="thumb" alt="" /> : <FileText />}
                <bdi>{asset.filename}</bdi>
                <span className="media-muted">{mimeBadge(asset.mime_type)} · {asset.public_release ? "Released" : "Private"}</span>
              </button>)}
            </div>
            {(offset > 0 || page.has_more) && <div className="media-dialog-actions">
              <button type="button" disabled={!offset || uploading} onClick={() => setOffset(offset - limit)}>Previous</button>
              <button type="button" disabled={!page.has_more || uploading} onClick={() => setOffset(offset + limit)}>Next</button>
            </div>}
          </>}
      </>}
  </dialog>, document.body)
}

export function SelectMedia({ label, allowed, onPick }: {
  label: string
  allowed: readonly SafeMime[]
  onPick: (value: AssetRef) => void
}) {
  const [open, setOpen] = useState(false)
  return <>
    <button type="button" className="entries-small-btn" aria-haspopup="dialog"
      disabled={!allowed.length} onClick={() => setOpen(true)}><Images />{label}</button>
    {open && <MediaPicker allowed={allowed} select={asset => {
      setOpen(false)
      onPick({ asset_id: asset.id })
    }} cancel={() => setOpen(false)} />}
  </>
}

export function AssetEditor({ value, constraints, onChange, onRemove, previewOnly }: {
  value?: AssetRef
  constraints: AssetConstraints
  onChange?: (ref: AssetRef, structural: boolean) => void
  onRemove?: () => void
  previewOnly?: boolean
}) {
  const media = useMedia()
  const allowed = SAFE_MIMES.filter(type => constraints.allowed_mime_types?.includes(type))
  const presets = PRESETS.filter(name => !constraints.presets?.length || constraints.presets.includes(name))
  const id = value?.asset_id
  const [asset, setAsset] = useState<Asset>()
  const [error, setError] = useState("")
  const [retry, setRetry] = useState(0)

  useEffect(() => {
    setAsset(undefined)
    setError("")
    if (!id) return
    const controller = new AbortController()
    media.getAsset(id, controller.signal).then(result => {
      if (controller.signal.aborted) return
      if (result.archived_at !== null) setError("Media unavailable.")
      else setAsset(result)
    }).catch(err => {
      if (!controller.signal.aborted) setError(err instanceof MediaError ? err.message : "Could not load media.")
    })
    return () => controller.abort()
  }, [media, id, retry])

  const selected = asset && asset.id === id ? asset : undefined
  const alt = value?.alt_override ?? selected?.alt_text ?? ""
  const preset = value?.preset ?? presets[0]
  const altTooLong = value?.alt_override && new TextEncoder().encode(value.alt_override).length > 2000
  return <div className="asset-editor">
    {id && (error ? <div className="media-alert" role="alert">{error}
      <button type="button" onClick={() => setRetry(n => n + 1)}>Retry media</button>
    </div> : !selected ? <span role="status">Loading media…</span> : <>
      {isImageMime(selected.mime_type) && preset && <VariantImage asset={selected} preset={preset} alt={alt} />}
      {!previewOnly && <>
        <strong><bdi>{selected.filename}</bdi> · {selected.public_release ? "Released" : "Private"}</strong>
        {value && onChange ? <>
          {isImageMime(selected.mime_type) && <label>Image variant
            <select value={value.preset ?? ""} onChange={e => {
              const next = { ...value }
              if (e.target.value) next.preset = e.target.value as Preset
              else delete next.preset
              onChange(next, true)
            }}>
              <option value="">No preference (preview {presets[0]})</option>
              {presets.map(name => <option key={name}>{name}</option>)}
            </select>
          </label>}
          <label>Alt text for this use
            <input type="text" value={alt} onChange={e => onChange({ ...value, alt_override: e.target.value }, false)} />
          </label>
          {value.alt_override === undefined ? <span className="media-muted">Using library alt text</span> :
            <button type="button" className="form-inline-action" onClick={() => {
              const next = { ...value }
              delete next.alt_override
              onChange(next, true)
            }}>Use library alt text</button>}
          {altTooLong && <span className="form-field-error">Keep alternative text within 2,000 UTF-8 bytes.</span>}
          {constraints.required_alt && !alt.trim() && <span className="form-field-error">Alternative text required.</span>}
        </> : <span>{alt}</span>}
      </>}
    </>)}
    {onChange && <div className="media-inspector-actions">
      <SelectMedia allowed={allowed} label={id ? "Replace media" : "Select media"} onPick={ref => onChange(ref, true)} />
      {id && onRemove && <button type="button" onClick={onRemove}>Remove media</button>}
    </div>}
    {!id && !onChange && <span>Not set</span>}
  </div>
}
