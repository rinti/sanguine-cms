import { useCallback, useEffect, useMemo, useRef, useState } from "react"
import { Link, useSearchParams } from "react-router"
import {
  ChevronDown, ChevronRight, FileText, Folder as FolderIcon, FolderOpen, FolderPlus,
  Image as ImageIcon, LayoutGrid, List, LoaderCircle, RefreshCw, Search, ShieldAlert,
  Upload, X,
} from "lucide-react"
import type { Identity } from "./api"
import { Heading } from "./components"
import {
  formatBytes, isImageMime, MediaError, mimeBadge, type AssetPage,
  type Folder, type MediaClient,
} from "./media-api"
import { MediaInspector } from "./media-inspector"
import type { Policy } from "./policy"
import "./media.css"

const PAGE_SIZE = 12

interface UploadItem {
  id: string
  filename: string
  size: number
  loaded: number
  total: number
  status: "uploading" | "done" | "aborted" | "error"
  error?: string
  controller: AbortController
}

interface FolderNode {
  folder: Folder
  children: FolderNode[]
}

function buildFolderTree(folders: Folder[]): {
  roots: FolderNode[]
  byId: Map<string, Folder>
} {
  const byId = new Map<string, Folder>()
  for (const folder of folders) byId.set(folder.id, folder)

  const nodeMap = new Map<string, FolderNode>()
  for (const folder of folders) nodeMap.set(folder.id, { folder, children: [] })

  const roots: FolderNode[] = []
  for (const folder of folders) {
    const node = nodeMap.get(folder.id)!
    if (folder.parent_id && nodeMap.has(folder.parent_id)) {
      nodeMap.get(folder.parent_id)!.children.push(node)
    } else {
      roots.push(node)
    }
  }
  return { roots, byId }
}

function buildBreadcrumbs(activeId: string | null, byId: Map<string, Folder>): Folder[] {
  if (!activeId) return []
  const chain: Folder[] = []
  const seen = new Set<string>()
  let cursor = byId.get(activeId)
  while (cursor && !seen.has(cursor.id)) {
    seen.add(cursor.id)
    chain.push(cursor)
    cursor = cursor.parent_id ? byId.get(cursor.parent_id) : undefined
  }
  return chain.reverse()
}

function FolderTreeBranch({ nodes, activeId, collapsed, toggleCollapse, onSelect, depth = 0 }: {
  nodes: FolderNode[]
  activeId: string | null
  collapsed: Set<string>
  toggleCollapse: (id: string) => void
  onSelect: (id: string) => void
  depth?: number
}) {
  if (!nodes.length) return null
  return <ul className={depth === 0 ? "media-tree-root" : "media-tree-branch"}>
    {nodes.map(({ folder, children }) => {
      const hasChildren = children.length > 0
      const isCollapsed = collapsed.has(folder.id)
      const isActive = folder.id === activeId
      return <li key={folder.id}>
        <div className="media-tree-row" style={{ paddingLeft: `${depth * 0.9}rem` }}>
          {hasChildren ? (
            <button
              type="button"
              className="media-tree-toggle"
              aria-expanded={!isCollapsed}
              aria-label={isCollapsed ? `Expand ${folder.name}` : `Collapse ${folder.name}`}
              onClick={() => toggleCollapse(folder.id)}
            >
              {isCollapsed ? <ChevronRight /> : <ChevronDown />}
            </button>
          ) : (
            <span className="media-tree-spacer" aria-hidden="true" />
          )}
          <button
            type="button"
            className={isActive ? "media-tree-item active" : "media-tree-item"}
            aria-current={isActive ? "location" : undefined}
            onClick={() => onSelect(folder.id)}
          >
            {isActive ? <FolderOpen /> : <FolderIcon />}
            <span><bdi>{folder.name}</bdi></span>
          </button>
        </div>
        {hasChildren && !isCollapsed && (
          <FolderTreeBranch
            nodes={children}
            activeId={activeId}
            collapsed={collapsed}
            toggleCollapse={toggleCollapse}
            onSelect={onSelect}
            depth={depth + 1}
          />
        )}
      </li>
    })}
  </ul>
}

export function Media({ user, media, policy }: {
  user: Identity
  media: MediaClient
  policy: Policy
}) {
  const [searchParams, setSearchParams] = useSearchParams()
  const requestedFolderId = searchParams.get("folder")

  const [folders, setFolders] = useState<Folder[]>([])
  const [foldersLoaded, setFoldersLoaded] = useState(false)
  const [foldersBusy, setFoldersBusy] = useState(true)
  const [foldersError, setFoldersError] = useState("")
  const [canCreateRoot, setCanCreateRoot] = useState(false)
  const [collapsed, setCollapsed] = useState<Set<string>>(() => new Set())
  const [reloadTick, setReloadTick] = useState(0)

  const [createOpen, setCreateOpen] = useState(false)
  const [createParentMode, setCreateParentMode] = useState<"root" | "active">("root")
  const [newFolderName, setNewFolderName] = useState("")
  const [creatingFolder, setCreatingFolder] = useState(false)
  const [createFolderError, setCreateFolderError] = useState("")

  const [assetsPage, setAssetsPage] = useState<AssetPage | null>(null)
  const [assetsBusy, setAssetsBusy] = useState(false)
  const [assetsError, setAssetsError] = useState("")
  const [inaccessibleFolder, setInaccessibleFolder] = useState(false)
  const [offset, setOffset] = useState(0)
  const [searchInput, setSearchInput] = useState("")
  const [appliedQuery, setAppliedQuery] = useState("")
  const [viewMode, setViewMode] = useState<"grid" | "list">("grid")

  const [selectedAssetId, setSelectedAssetId] = useState<string | null>(null)
  const [thumbnails, setThumbnails] = useState<Record<string, string>>({})
  const [uploads, setUploads] = useState<UploadItem[]>([])
  const [dragActive, setDragActive] = useState(false)
  const [notice, setNotice] = useState("")

  const uploadsRef = useRef<UploadItem[]>([])
  uploadsRef.current = uploads
  const fileInputRef = useRef<HTMLInputElement>(null)
  const feedbackRef = useRef<HTMLDivElement>(null)
  const uploadCounterRef = useRef(0)

  const { roots, byId } = useMemo(() => buildFolderTree(folders), [folders])

  const activeFolderId = useMemo(() => {
    if (requestedFolderId) return requestedFolderId
    return roots[0]?.folder.id ?? null
  }, [requestedFolderId, roots])

  const activeFolder = activeFolderId ? byId.get(activeFolderId) ?? null : null
  const breadcrumbs = useMemo(
    () => buildBreadcrumbs(activeFolder?.id ?? null, byId),
    [activeFolder, byId],
  )
  const selectedAsset = useMemo(
    () => assetsPage?.items.find(item => item.id === selectedAssetId) ?? null,
    [assetsPage, selectedAssetId],
  )

  const abortActiveUploads = useCallback(() => {
    for (const item of uploadsRef.current) {
      if (item.status === "uploading") item.controller.abort()
    }
    setUploads([])
  }, [])

  // Abort uploads on unmount or session end.
  useEffect(() => {
    const onAbort = () => abortActiveUploads()
    media.signal.addEventListener("abort", onAbort, { once: true })
    return () => {
      media.signal.removeEventListener("abort", onAbort)
      abortActiveUploads()
    }
  }, [media, abortActiveUploads])

  // Load authorized folders and Space media capability.
  useEffect(() => {
    const controller = new AbortController()
    setFoldersBusy(true)
    setFoldersError("")

    Promise.all([
      media.listAllFolders(controller.signal),
      policy.capabilities({ kind: "space", id: user.space_id }, user.principal_id, controller.signal),
    ]).then(([folderList, spaceCaps]) => {
      if (controller.signal.aborted) return
      setFolders(folderList)
      setCanCreateRoot(spaceCaps.actions.includes("media") || spaceCaps.actions.includes("admin"))
      setFoldersLoaded(true)
      setFoldersBusy(false)
    }).catch(err => {
      if (controller.signal.aborted) return
      setFolders([])
      setCanCreateRoot(false)
      setFoldersError(err instanceof MediaError ? err.message : "Could not load media folders. Check your connection and refresh.")
      setFoldersLoaded(true)
      setFoldersBusy(false)
    })

    return () => controller.abort()
  }, [media, policy, user.space_id, user.principal_id, reloadTick])

  // Load paged assets for the active folder (including verifying inaccessible requested folder IDs).
  useEffect(() => {
    if (!foldersLoaded) return
    if (!activeFolderId) {
      setAssetsPage(null)
      setAssetsBusy(false)
      setAssetsError("")
      setInaccessibleFolder(false)
      return
    }

    const controller = new AbortController()
    setAssetsBusy(true)
    setAssetsError("")
    setInaccessibleFolder(false)

    media.listAssets({
      folder_id: activeFolderId,
      q: appliedQuery,
      limit: PAGE_SIZE,
      offset,
    }, controller.signal).then(page => {
      if (controller.signal.aborted) return
      setAssetsPage(page)
      setAssetsBusy(false)
    }).catch(err => {
      if (controller.signal.aborted) return
      setAssetsPage(null)
      if (err instanceof MediaError && (err.status === 404 || err.status === 403)) {
        setInaccessibleFolder(true)
        setAssetsError("You do not have access to this folder, or it does not exist in this Space.")
      } else {
        setAssetsError(err instanceof MediaError ? err.message : "Could not load media assets. Refresh and try again.")
      }
      setAssetsBusy(false)
    })

    return () => controller.abort()
  }, [media, foldersLoaded, activeFolderId, appliedQuery, offset, reloadTick])

  // Fetch private image thumbnails for the current page and strictly revoke all object URLs on change/unmount/sign-out.
  useEffect(() => {
    const items = assetsPage?.items ?? []
    const images = items.filter(item => isImageMime(item.mime_type))
    const controller = new AbortController()
    const createdUrls = new Set<string>()

    const revokeAll = () => {
      controller.abort()
      for (const url of createdUrls) URL.revokeObjectURL(url)
      createdUrls.clear()
    }

    media.signal.addEventListener("abort", revokeAll, { once: true })
    setThumbnails({})

    if (images.length > 0) {
      for (const asset of images) {
        media.fetchContent(asset.id, asset.mime_type, controller.signal).then(blob => {
          if (controller.signal.aborted || media.signal.aborted) return
          const url = URL.createObjectURL(blob)
          createdUrls.add(url)
          setThumbnails(prev => (controller.signal.aborted ? prev : { ...prev, [asset.id]: url }))
        }).catch(() => {
          // Graceful fallback icon is shown when a thumbnail fails or aborts.
        })
      }
    }

    return () => {
      media.signal.removeEventListener("abort", revokeAll)
      revokeAll()
      setThumbnails({})
    }
  }, [media, assetsPage])

  function selectFolder(folderId: string | null) {
    abortActiveUploads()
    setSelectedAssetId(null)
    setOffset(0)
    setNotice("")
    setCreateFolderError("")
    if (folderId) {
      setSearchParams({ folder: folderId })
    } else {
      setSearchParams({})
    }
  }

  function toggleCollapse(id: string) {
    setCollapsed(prev => {
      const next = new Set(prev)
      if (next.has(id)) next.delete(id)
      else next.add(id)
      return next
    })
  }

  function triggerRefresh(message = "") {
    setNotice(message)
    setReloadTick(tick => tick + 1)
  }

  async function handleCreateFolder(event: React.FormEvent) {
    event.preventDefault()
    const trimmed = newFolderName.trim()
    if (!trimmed || creatingFolder) return
    const parentId = (createParentMode === "active" || !canCreateRoot) && activeFolder ? activeFolder.id : null
    const controller = new AbortController()
    setCreatingFolder(true)
    setCreateFolderError("")
    setNotice("")
    try {
      const created = await media.createFolder(trimmed, parentId, controller.signal)
      setNewFolderName("")
      setCreateOpen(false)
      if (parentId) {
        setCollapsed(prev => {
          const next = new Set(prev)
          next.delete(parentId)
          return next
        })
      }
      setSearchParams({ folder: created.id })
      setOffset(0)
      setSelectedAssetId(null)
      setNotice(`Created folder “${created.name}”.`)
      setReloadTick(tick => tick + 1)
    } catch (err) {
      if (err instanceof DOMException && err.name === "AbortError") return
      if (err instanceof MediaError && err.status === 409) {
        setCreateFolderError("A folder with that name already exists in this location.")
      } else {
        setCreateFolderError(err instanceof MediaError ? err.message : "Could not create folder. Try again.")
      }
    } finally {
      setCreatingFolder(false)
    }
  }

  function enqueueUploads(fileList: FileList | File[]) {
    if (!activeFolder || inaccessibleFolder) return
    const targetFolderId = activeFolder.id
    const files = Array.from(fileList)
    if (!files.length) return

    setNotice("")

    for (const file of files) {
      const id = `upload-${++uploadCounterRef.current}`
      const controller = new AbortController()
      const entry: UploadItem = {
        id,
        filename: file.name || "upload",
        size: file.size,
        loaded: 0,
        total: Math.max(file.size, 1),
        status: "uploading",
        controller,
      }
      setUploads(prev => [entry, ...prev])

      media.uploadAsset({
        folder_id: targetFolderId,
        file,
        signal: controller.signal,
        onProgress: (loaded, total) => {
          setUploads(prev => prev.map(item =>
            item.id === id ? { ...item, loaded, total: Math.max(total, 1) } : item,
          ))
        },
      }).then(created => {
        setUploads(prev => prev.map(item =>
          item.id === id ? { ...item, loaded: item.total, status: "done" } : item,
        ))
        setNotice(`Uploaded “${created.filename}”.`)
        setOffset(0)
        setReloadTick(tick => tick + 1)
      }).catch(err => {
        if (err instanceof DOMException && err.name === "AbortError") {
          setUploads(prev => prev.map(item =>
            item.id === id ? { ...item, status: "aborted", error: "Upload canceled." } : item,
          ))
          return
        }
        const message = err instanceof MediaError
          ? err.message
          : "Upload failed. Check your connection and try again."
        setUploads(prev => prev.map(item =>
          item.id === id ? { ...item, status: "error", error: message } : item,
        ))
      })
    }
  }

  function cancelUpload(id: string) {
    const item = uploadsRef.current.find(entry => entry.id === id)
    if (item && item.status === "uploading") {
      item.controller.abort()
    }
  }

  function dismissUpload(id: string) {
    setUploads(prev => prev.filter(item => item.id !== id))
  }

  const canCreateAnyFolder = canCreateRoot || activeFolder !== null
  const noAccessAnywhere = foldersLoaded && !foldersBusy && !foldersError && folders.length === 0 && !canCreateRoot && !requestedFolderId
  const emptySpaceWithPermission = foldersLoaded && !foldersBusy && !foldersError && folders.length === 0 && canCreateRoot && !requestedFolderId

  function openCreateFolder(mode: "root" | "active") {
    setCreateParentMode(mode)
    setCreateFolderError("")
    setCreateOpen(true)
  }

  return <div className="media">
    <div className="media-header-row">
      <Heading>Media</Heading>
      <div className="media-header-actions">
        <button type="button" className="media-secondary-btn" disabled={foldersBusy || assetsBusy}
          onClick={() => triggerRefresh("Media library refreshed.")}>
          <RefreshCw />Refresh
        </button>
      </div>
    </div>

    <div ref={feedbackRef} tabIndex={-1} className="media-feedback">
      {notice && <div role="status" className="media-notice">{notice}</div>}
      {foldersError && <div role="alert" className="media-alert">{foldersError}</div>}
    </div>

    {noAccessAnywhere ? (
      <section className="media-empty-card" aria-label="Media permissions">
        <div className="media-empty-icon"><ShieldAlert /></div>
        <h2>No accessible media folders</h2>
        <p>
          You do not currently have <strong>Manage media</strong> permission on this Space or any folder.
          Ask a Space administrator to grant you Manage media access, then refresh this page.
        </p>
        <div className="media-empty-actions">
          <button type="button" className="action" onClick={() => triggerRefresh("Checked media permissions.")}>
            <RefreshCw />Refresh library
          </button>
          <Link to="/access">Check my access</Link>
        </div>
      </section>
    ) : (
      <div className={selectedAsset ? "media-layout with-inspector" : "media-layout"}>
        <section className="media-folders-pane" aria-label="Folders">
          <div className="media-pane-head">
            <h2>Folders</h2>
            {canCreateAnyFolder && (
              <button
                type="button"
                className="media-small-btn"
                onClick={() => openCreateFolder(activeFolder ? "active" : "root")}
              >
                <FolderPlus />New folder
              </button>
            )}
          </div>

          {createOpen && (
            <form className="media-create-folder" onSubmit={handleCreateFolder}>
              {canCreateRoot && activeFolder && (
                <label>
                  Location
                  <select
                    value={createParentMode}
                    onChange={event => setCreateParentMode(event.target.value === "active" ? "active" : "root")}
                  >
                    <option value="root">Top-level in Space</option>
                    <option value="active">Inside {activeFolder.name}</option>
                  </select>
                </label>
              )}
              <label>
                Folder name
                <input
                  type="text"
                  name="folder_name"
                  required
                  maxLength={128}
                  pattern=".*\S.*"
                  autoComplete="off"
                  value={newFolderName}
                  onChange={event => setNewFolderName(event.target.value)}
                  placeholder="e.g. Editorial photos"
                />
              </label>
              {createFolderError && <div role="alert" className="media-alert">{createFolderError}</div>}
              <div className="media-create-actions">
                <button type="submit" className="action" disabled={creatingFolder}>
                  {creatingFolder ? <><LoaderCircle className="spin" />Creating…</> : "Create folder"}
                </button>
                <button type="button" className="media-secondary-btn" disabled={creatingFolder}
                  onClick={() => { setCreateOpen(false); setCreateFolderError("") }}>
                  Cancel
                </button>
              </div>
            </form>
          )}

          {foldersBusy && !foldersLoaded ? (
            <p role="status" className="media-muted"><LoaderCircle className="spin" /> Loading folders…</p>
          ) : roots.length > 0 ? (
            <nav aria-label="Media folders" className="media-tree-nav">
              <FolderTreeBranch
                nodes={roots}
                activeId={activeFolder?.id ?? null}
                collapsed={collapsed}
                toggleCollapse={toggleCollapse}
                onSelect={id => selectFolder(id)}
              />
            </nav>
          ) : (
            <p className="media-muted">No folders yet.</p>
          )}
        </section>

        <section className="media-browser-pane" aria-label="Assets">
          {emptySpaceWithPermission ? (
            <div className="media-empty-state">
              <FolderOpen />
              <h2>No media folders yet</h2>
              <p>Create your first folder to start organizing and uploading private images and PDF documents.</p>
              <button type="button" className="action" onClick={() => openCreateFolder("root")}>
                <FolderPlus />Create first folder
              </button>
            </div>
          ) : inaccessibleFolder ? (
            <div className="media-empty-state" role="alert">
              <ShieldAlert />
              <h2>Folder unavailable or access denied</h2>
              <p>{assetsError}</p>
              <div className="media-empty-actions">
                {roots.length > 0 && (
                  <button type="button" className="action" onClick={() => selectFolder(roots[0].folder.id)}>
                    Open accessible folder
                  </button>
                )}
                <button type="button" className="media-secondary-btn" onClick={() => triggerRefresh()}>
                  <RefreshCw />Refresh
                </button>
              </div>
            </div>
          ) : (
            <>
              <div className="media-browser-top">
                <nav aria-label="Breadcrumb" className="media-breadcrumbs">
                  <ol>
                    <li><span>Media</span></li>
                    {breadcrumbs.map((crumb, index) => {
                      const isLast = index === breadcrumbs.length - 1
                      return <li key={crumb.id}>
                        <ChevronRight aria-hidden="true" />
                        {isLast ? (
                          <span aria-current="page"><bdi>{crumb.name}</bdi></span>
                        ) : (
                          <button type="button" onClick={() => selectFolder(crumb.id)}>
                            <bdi>{crumb.name}</bdi>
                          </button>
                        )}
                      </li>
                    })}
                  </ol>
                </nav>

                <div className="media-toolbar">
                  <form className="media-search-form" role="search" onSubmit={event => {
                    event.preventDefault()
                    setOffset(0)
                    setAppliedQuery(searchInput.trim())
                  }}>
                    <label className="sr-only" htmlFor="media-search">Search assets in folder</label>
                    <div className="media-search-box">
                      <Search aria-hidden="true" />
                      <input
                        id="media-search"
                        type="search"
                        placeholder="Search filename, alt text, attribution…"
                        value={searchInput}
                        onChange={event => {
                          const next = event.target.value
                          setSearchInput(next)
                          if (next === "" && appliedQuery !== "") {
                            setOffset(0)
                            setAppliedQuery("")
                          }
                        }}
                      />
                    </div>
                    <button type="submit" className="media-secondary-btn">Search</button>
                    {appliedQuery && (
                      <button type="button" className="media-secondary-btn" onClick={() => {
                        setSearchInput("")
                        setAppliedQuery("")
                        setOffset(0)
                      }}>Clear</button>
                    )}
                  </form>

                  <div className="media-view-toggle" role="group" aria-label="Asset layout">
                    <button
                      type="button"
                      aria-pressed={viewMode === "grid"}
                      onClick={() => setViewMode("grid")}
                    >
                      <LayoutGrid />Grid
                    </button>
                    <button
                      type="button"
                      aria-pressed={viewMode === "list"}
                      onClick={() => setViewMode("list")}
                    >
                      <List />List
                    </button>
                  </div>
                </div>
              </div>

              {activeFolder && (
                <div
                  className={dragActive ? "media-dropzone dragging" : "media-dropzone"}
                  onDragEnter={event => {
                    event.preventDefault()
                    setDragActive(true)
                  }}
                  onDragOver={event => {
                    event.preventDefault()
                    if (!dragActive) setDragActive(true)
                  }}
                  onDragLeave={event => {
                    event.preventDefault()
                    if (!event.currentTarget.contains(event.relatedTarget as Node | null)) {
                      setDragActive(false)
                    }
                  }}
                  onDrop={event => {
                    event.preventDefault()
                    setDragActive(false)
                    if (event.dataTransfer.files?.length) {
                      enqueueUploads(event.dataTransfer.files)
                    }
                  }}
                >
                  <Upload aria-hidden="true" />
                  <div className="media-dropzone-copy">
                    <strong>Upload to <bdi>{activeFolder.name}</bdi></strong>
                    <p>Drag and drop PNG, JPEG, WebP, or PDF files here, or choose files from your device.</p>
                  </div>
                  <input
                    ref={fileInputRef}
                    id="media-upload-input"
                    type="file"
                    multiple
                    className="sr-only"
                    aria-label="Choose files to upload"
                    onChange={event => {
                      if (event.currentTarget.files?.length) {
                        enqueueUploads(event.currentTarget.files)
                      }
                      event.currentTarget.value = ""
                    }}
                  />
                  <button
                    type="button"
                    className="action"
                    onClick={() => fileInputRef.current?.click()}
                  >
                    <Upload />Choose files
                  </button>
                </div>
              )}

              {uploads.length > 0 && (
                <div className="media-uploads" aria-label="Uploads">
                  {uploads.map(item => {
                    const pct = Math.min(100, Math.round((item.loaded / item.total) * 100))
                    return <div key={item.id} className={`media-upload-row status-${item.status}`}>
                      <div className="media-upload-info">
                        <span className="media-upload-name"><bdi>{item.filename}</bdi></span>
                        <span className="media-upload-meta">
                          {item.status === "uploading" && `${pct}% · ${formatBytes(item.loaded)} / ${formatBytes(item.size)}`}
                          {item.status === "done" && "Uploaded"}
                          {item.status === "aborted" && "Upload canceled."}
                        </span>
                      </div>
                      {item.status === "uploading" && (
                        <progress
                          max={item.total}
                          value={item.loaded}
                          aria-label={`Uploading ${item.filename}`}
                        />
                      )}
                      {item.status === "error" && item.error && (
                        <div role="alert" className="media-upload-error">{item.error}</div>
                      )}
                      <div className="media-upload-actions">
                        {item.status === "uploading" ? (
                          <button
                            type="button"
                            className="media-secondary-btn"
                            aria-label={`Cancel upload of ${item.filename}`}
                            onClick={() => cancelUpload(item.id)}
                          >
                            Cancel upload
                          </button>
                        ) : (
                          <button
                            type="button"
                            className="media-icon-btn"
                            aria-label={`Dismiss upload status for ${item.filename}`}
                            onClick={() => dismissUpload(item.id)}
                          >
                            <X />
                          </button>
                        )}
                      </div>
                    </div>
                  })}
                </div>
              )}

              {assetsError && !inaccessibleFolder && (
                <div role="alert" className="media-alert">
                  <p>{assetsError}</p>
                  <button type="button" className="media-secondary-btn" onClick={() => triggerRefresh()}>
                    <RefreshCw />Retry
                  </button>
                </div>
              )}

              {assetsBusy ? (
                <div className="media-loading-state" role="status">
                  <LoaderCircle className="spin" /> Loading assets…
                </div>
              ) : assetsPage && assetsPage.items.length === 0 ? (
                <div className="media-empty-state">
                  <ImageIcon />
                  <h2>{appliedQuery ? "No matching assets" : "This folder is empty"}</h2>
                  <p>
                    {appliedQuery
                      ? `No assets matched “${appliedQuery}” in this folder.`
                      : "Select or drag PNG, JPEG, WebP, or PDF files above to upload your first asset."}
                  </p>
                </div>
              ) : assetsPage ? (
                <>
                  <ul className={viewMode === "grid" ? "media-asset-grid" : "media-asset-list"} aria-label="Media assets">
                    {assetsPage.items.map(asset => {
                      const isSelected = asset.id === selectedAssetId
                      const thumbUrl = thumbnails[asset.id]
                      const isImg = isImageMime(asset.mime_type)
                      return <li key={asset.id}>
                        <button
                          type="button"
                          data-asset-id={asset.id}
                          className={isSelected ? "media-asset-card selected" : "media-asset-card"}
                          aria-pressed={isSelected}
                          onClick={() => setSelectedAssetId(asset.id)}
                        >
                          <div className="media-thumb">
                            {isImg ? (
                              thumbUrl ? (
                                <img src={thumbUrl} alt="" />
                              ) : (
                                <span className="media-thumb-placeholder" aria-hidden="true">
                                  <ImageIcon />
                                </span>
                              )
                            ) : (
                              <span className="media-thumb-doc" aria-hidden="true">
                                <FileText />
                                <span>PDF</span>
                              </span>
                            )}
                          </div>
                          <div className="media-card-body">
                            <span className="media-card-name"><bdi>{asset.filename}</bdi></span>
                            <span className="media-card-meta">
                              <span className="media-badge">{mimeBadge(asset.mime_type)}</span>
                              <span>{formatBytes(asset.byte_size)}</span>
                              {asset.width !== null && asset.height !== null && (
                                <span>{asset.width}×{asset.height}</span>
                              )}
                            </span>
                            {asset.alt_text && (
                              <span className="media-card-alt"><bdi>{asset.alt_text}</bdi></span>
                            )}
                          </div>
                        </button>
                      </li>
                    })}
                  </ul>

                  <div className="media-pagination">
                    <span className="media-muted">
                      Showing {assetsPage.offset + 1}–{assetsPage.offset + assetsPage.items.length}
                      {assetsPage.has_more ? "+" : ""}
                    </span>
                    <div className="media-pagination-buttons">
                      <button
                        type="button"
                        className="media-secondary-btn"
                        disabled={offset === 0 || assetsBusy}
                        onClick={() => {
                          setSelectedAssetId(null)
                          setOffset(prev => Math.max(0, prev - PAGE_SIZE))
                        }}
                      >
                        Previous
                      </button>
                      <button
                        type="button"
                        className="media-secondary-btn"
                        disabled={!assetsPage.has_more || assetsBusy}
                        onClick={() => {
                          setSelectedAssetId(null)
                          setOffset(prev => prev + PAGE_SIZE)
                        }}
                      >
                        Next
                      </button>
                    </div>
                  </div>
                </>
              ) : null}
            </>
          )}
        </section>

        {selectedAsset && (
          <MediaInspector
            asset={selectedAsset}
            media={media}
            onClose={() => {
              const previousId = selectedAssetId
              setSelectedAssetId(null)
              if (previousId) {
                window.setTimeout(() => {
                  const target = document.querySelector<HTMLButtonElement>(`[data-asset-id="${CSS.escape(previousId)}"]`)
                  target?.focus()
                }, 0)
              }
            }}
            onUpdated={updated => {
              setAssetsPage(prev => prev ? {
                ...prev,
                items: prev.items.map(item => item.id === updated.id ? updated : item),
              } : prev)
            }}
            onArchived={archivedId => {
              const wasLastOnPage = (assetsPage?.items.length ?? 0) <= 1 && offset > 0
              setSelectedAssetId(null)
              setAssetsPage(prev => prev ? {
                ...prev,
                items: prev.items.filter(item => item.id !== archivedId),
              } : prev)
              if (wasLastOnPage) {
                setOffset(prev => Math.max(0, prev - PAGE_SIZE))
              }
              setNotice("Asset archived.")
              setReloadTick(tick => tick + 1)
              window.setTimeout(() => feedbackRef.current?.focus(), 0)
            }}
          />
        )}
      </div>
    )}
  </div>
}
