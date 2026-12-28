import { useEffect, useLayoutEffect, useRef, useState } from "react"
import { Archive, Download, FileText, LoaderCircle, RefreshCw, X } from "lucide-react"
import {
  formatBytes, isImageMime, MediaError, mimeBadge, type Asset, type MediaClient,
} from "./media-api"

function ArchiveDialog({ filename, busy, onCancel, onConfirm }: {
  filename: string
  busy: boolean
  onCancel: () => void
  onConfirm: () => void
}) {
  const ref = useRef<HTMLDialogElement>(null)
  const cancelRef = useRef<HTMLButtonElement>(null)

  useEffect(() => {
    const dialog = ref.current!
    if (!dialog.open) dialog.showModal()
    cancelRef.current?.focus()
    return () => {
      if (dialog.open) dialog.close()
    }
  }, [])

  function dismiss() {
    if (ref.current?.open) ref.current.close()
    onCancel()
  }

  return <dialog
    ref={ref}
    className="media-dialog"
    aria-labelledby="archive-dialog-title"
    aria-describedby="archive-dialog-detail"
    onCancel={event => {
      event.preventDefault()
      if (!busy) dismiss()
    }}
  >
    <h2 id="archive-dialog-title">Archive asset</h2>
    <p id="archive-dialog-detail">
      Archive “<bdi>{filename}</bdi>”? Archived assets are hidden from the media library.
    </p>
    <div className="media-dialog-actions">
      <button ref={cancelRef} type="button" disabled={busy} onClick={dismiss}>Cancel</button>
      <button type="button" className="action" disabled={busy} onClick={onConfirm}>
        {busy ? <><LoaderCircle className="spin" />Archiving…</> : "Confirm archive"}
      </button>
    </div>
  </dialog>
}

export function MediaInspector({ asset, media, onClose, onUpdated, onArchived }: {
  asset: Asset
  media: MediaClient
  onClose: () => void
  onUpdated: (updated: Asset) => void
  onArchived: (archivedId: string) => void
}) {
  const [altText, setAltText] = useState(asset.alt_text)
  const [attribution, setAttribution] = useState(asset.attribution)
  const [saving, setSaving] = useState(false)
  const [reloading, setReloading] = useState(false)
  const [downloading, setDownloading] = useState(false)
  const [archiving, setArchiving] = useState(false)
  const [confirmOpen, setConfirmOpen] = useState(false)
  const [conflict, setConflict] = useState(false)
  const [error, setError] = useState("")
  const [notice, setNotice] = useState("")

  const [previewUrl, setPreviewUrl] = useState<string | null>(null)
  const [previewLoading, setPreviewLoading] = useState(true)
  const [previewError, setPreviewError] = useState("")

  const archiveTriggerRef = useRef<HTMLButtonElement>(null)
  const wasConfirmOpenRef = useRef(false)
  const downloadUrlsRef = useRef<Set<string>>(new Set())

  useLayoutEffect(() => {
    if (wasConfirmOpenRef.current && !confirmOpen) {
      archiveTriggerRef.current?.focus()
    }
    wasConfirmOpenRef.current = confirmOpen
  }, [confirmOpen])

  const prevAssetIdRef = useRef(asset.id)

  // Sync form state whenever a different asset or a newer server version is loaded.
  useEffect(() => {
    const changedAsset = prevAssetIdRef.current !== asset.id
    prevAssetIdRef.current = asset.id
    setAltText(asset.alt_text)
    setAttribution(asset.attribution)
    setConflict(false)
    setError("")
    setConfirmOpen(false)
    if (changedAsset) setNotice("")
  }, [asset.id, asset.version, asset.alt_text, asset.attribution])

  // Fetch private image thumbnail or PDF document preview via authorized fetch -> Blob object URL.
  useEffect(() => {
    const controller = new AbortController()
    let activeUrl: string | null = null

    const revoke = () => {
      if (activeUrl) {
        URL.revokeObjectURL(activeUrl)
        activeUrl = null
      }
    }

    const onSessionAbort = () => {
      controller.abort()
      revoke()
    }
    media.signal.addEventListener("abort", onSessionAbort, { once: true })

    setPreviewUrl(null)
    setPreviewLoading(true)
    setPreviewError("")

    media.fetchContent(asset.id, asset.mime_type, controller.signal).then(blob => {
      if (controller.signal.aborted || media.signal.aborted) return
      activeUrl = URL.createObjectURL(blob)
      setPreviewUrl(activeUrl)
      setPreviewLoading(false)
    }).catch(err => {
      if (controller.signal.aborted || media.signal.aborted) return
      setPreviewError(err instanceof MediaError ? err.message : "Could not load private preview.")
      setPreviewLoading(false)
    })

    return () => {
      media.signal.removeEventListener("abort", onSessionAbort)
      controller.abort()
      revoke()
      setPreviewUrl(null)
    }
  }, [media, asset.id, asset.mime_type, asset.sha256])

  // Revoke any transient download object URLs on unmount or session end.
  useEffect(() => {
    const urls = downloadUrlsRef.current
    const revokeAll = () => {
      for (const url of urls) URL.revokeObjectURL(url)
      urls.clear()
    }
    media.signal.addEventListener("abort", revokeAll, { once: true })
    return () => {
      media.signal.removeEventListener("abort", revokeAll)
      revokeAll()
    }
  }, [media])

  const isDirty = altText !== asset.alt_text || attribution !== asset.attribution

  async function handleSave(event: React.FormEvent) {
    event.preventDefault()
    if (!isDirty || saving) return
    const controller = new AbortController()
    setSaving(true)
    setError("")
    setNotice("")
    setConflict(false)
    try {
      const updated = await media.updateAsset(asset.id, {
        version: asset.version,
        alt_text: altText,
        attribution,
      }, controller.signal)
      onUpdated(updated)
      setNotice("Metadata saved.")
    } catch (err) {
      if (err instanceof DOMException && err.name === "AbortError") return
      if (err instanceof MediaError && err.status === 409) {
        setConflict(true)
        setError("Version conflict: this asset was changed or archived elsewhere. Reload the latest version before saving.")
      } else {
        setError(err instanceof MediaError ? err.message : "Could not save metadata. Try again.")
      }
    } finally {
      setSaving(false)
    }
  }

  async function handleReloadLatest() {
    if (reloading) return
    const controller = new AbortController()
    setReloading(true)
    setError("")
    setNotice("")
    try {
      const latest = await media.getAsset(asset.id, controller.signal)
      onUpdated(latest)
      setAltText(latest.alt_text)
      setAttribution(latest.attribution)
      setConflict(false)
      setNotice("Loaded latest version.")
    } catch (err) {
      if (err instanceof DOMException && err.name === "AbortError") return
      setError(err instanceof MediaError ? err.message : "Could not reload the latest asset version.")
    } finally {
      setReloading(false)
    }
  }

  async function handleDownload() {
    if (downloading) return
    const controller = new AbortController()
    setDownloading(true)
    setError("")
    setNotice("")
    try {
      const blob = await media.fetchContent(asset.id, asset.mime_type, controller.signal)
      if (controller.signal.aborted || media.signal.aborted) return
      const url = URL.createObjectURL(blob)
      downloadUrlsRef.current.add(url)
      const anchor = document.createElement("a")
      anchor.href = url
      anchor.download = asset.filename
      anchor.rel = "noopener"
      document.body.appendChild(anchor)
      anchor.click()
      anchor.remove()
      window.setTimeout(() => {
        if (downloadUrlsRef.current.delete(url)) {
          URL.revokeObjectURL(url)
        }
      }, 1500)
      setNotice("Download started.")
    } catch (err) {
      if (err instanceof DOMException && err.name === "AbortError") return
      setError(err instanceof MediaError ? err.message : "Could not download asset.")
    } finally {
      setDownloading(false)
    }
  }

  async function handleConfirmArchive() {
    if (archiving) return
    const controller = new AbortController()
    setArchiving(true)
    setError("")
    setNotice("")
    try {
      await media.archiveAsset(asset.id, asset.version, controller.signal)
      setConfirmOpen(false)
      onArchived(asset.id)
    } catch (err) {
      if (err instanceof DOMException && err.name === "AbortError") return
      setConfirmOpen(false)
      if (err instanceof MediaError && err.status === 409) {
        setConflict(true)
        setError("Version conflict: this asset was changed or already archived. Reload the latest version.")
      } else {
        setError(err instanceof MediaError ? err.message : "Could not archive asset.")
      }
      setArchiving(false)
    }
  }

  function closeDialog() {
    setConfirmOpen(false)
  }

  const updatedDate = new Date(asset.updated_ms)

  return <section className="media-inspector" aria-label="Asset details">
    <div className="media-inspector-head">
      <div>
        <span className="media-badge">{mimeBadge(asset.mime_type)}</span>
        <h2><bdi>{asset.filename}</bdi></h2>
      </div>
      <button type="button" className="media-icon-btn" aria-label="Close asset details" onClick={onClose}>
        <X />
      </button>
    </div>

    <div className="media-preview-stage">
      {previewLoading && <div className="media-preview-placeholder" role="status">
        <LoaderCircle className="spin" /> Loading preview…
      </div>}
      {!previewLoading && previewError && <div className="media-preview-placeholder" role="alert">
        {previewError}
      </div>}
      {!previewLoading && !previewError && previewUrl && (
        isImageMime(asset.mime_type) ? (
          <img
            className="media-preview-image"
            src={previewUrl}
            alt={asset.alt_text || asset.filename}
          />
        ) : (
          <object
            className="media-preview-doc"
            data={previewUrl}
            type="application/pdf"
            aria-label={`Document preview of ${asset.filename}`}
          >
            <div className="media-preview-doc-fallback">
              <FileText />
              <p>PDF document ready (<bdi>{asset.filename}</bdi>). Use Download to open locally.</p>
            </div>
          </object>
        )
      )}
    </div>

    <div className="media-inspector-actions">
      <button type="button" className="media-secondary-btn" disabled={downloading} onClick={handleDownload}>
        {downloading ? <><LoaderCircle className="spin" />Downloading…</> : <><Download />Download</>}
      </button>
      <button
        ref={archiveTriggerRef}
        type="button"
        className="media-danger-btn"
        disabled={archiving}
        onClick={() => setConfirmOpen(true)}
      >
        <Archive />Archive asset
      </button>
    </div>

    <form className="media-meta-form" onSubmit={handleSave}>
      <div className="media-meta-head">
        <h3>Metadata</h3>
        {isDirty && <span className="media-dirty-pill" role="status">Unsaved changes</span>}
      </div>

      <label>
        Alt text
        <input
          type="text"
          name="alt_text"
          maxLength={2000}
          value={altText}
          onChange={event => setAltText(event.target.value)}
          placeholder="Describe this asset for assistive technologies"
          autoComplete="off"
        />
      </label>

      <label>
        Attribution
        <input
          type="text"
          name="attribution"
          maxLength={1000}
          value={attribution}
          onChange={event => setAttribution(event.target.value)}
          placeholder="Photographer, source, or license credit"
          autoComplete="off"
        />
      </label>

      {error && <div role="alert" className="media-alert">
        <p>{error}</p>
        {conflict && <button
          type="button"
          className="media-secondary-btn"
          disabled={reloading}
          onClick={handleReloadLatest}
        >
          {reloading ? <><LoaderCircle className="spin" />Reloading…</> : <><RefreshCw />Reload latest version</>}
        </button>}
      </div>}
      {notice && <div role="status" className="media-notice">{notice}</div>}

      <div className="media-meta-buttons">
        <button type="submit" className="action" disabled={!isDirty || saving}>
          {saving ? <><LoaderCircle className="spin" />Saving…</> : "Save metadata"}
        </button>
        {isDirty && <button
          type="button"
          className="media-secondary-btn"
          disabled={saving}
          onClick={() => {
            setAltText(asset.alt_text)
            setAttribution(asset.attribution)
            setConflict(false)
            setError("")
            setNotice("")
          }}
        >
          Discard changes
        </button>}
      </div>
    </form>

    <dl className="media-details-list">
      <div><dt>Type</dt><dd><code>{asset.mime_type}</code></dd></div>
      <div><dt>Size</dt><dd>{formatBytes(asset.byte_size)}</dd></div>
      {asset.width !== null && asset.height !== null && (
        <div><dt>Dimensions</dt><dd>{asset.width} × {asset.height} px</dd></div>
      )}
      <div><dt>Version</dt><dd>v{asset.version}</dd></div>
      <div><dt>Updated</dt><dd>
        <time dateTime={updatedDate.toISOString()}>{updatedDate.toLocaleString(undefined, {
          dateStyle: "medium", timeStyle: "short",
        })}</time>
      </dd></div>
      <div><dt>SHA-256</dt><dd><code className="media-sha" title={asset.sha256}>{asset.sha256.slice(0, 16)}…</code></dd></div>
      <div><dt>Asset ID</dt><dd><code>{asset.id}</code></dd></div>
    </dl>

    {confirmOpen && <ArchiveDialog
      filename={asset.filename}
      busy={archiving}
      onCancel={closeDialog}
      onConfirm={handleConfirmArchive}
    />}
  </section>
}
