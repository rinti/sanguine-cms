import { managementRequest } from "./api"

export type SafeMime = "image/png" | "image/jpeg" | "image/webp" | "application/pdf"

export const SAFE_MIMES: readonly SafeMime[] = [
  "image/png",
  "image/jpeg",
  "image/webp",
  "application/pdf",
]

export interface Folder {
  id: string
  space_id: string
  parent_id: string | null
  name: string
  created_by: string
  created_ms: number
  updated_ms: number
}

export function buildBreadcrumbs(activeId: string | null, byId: Map<string, Folder>): Folder[] {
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

export interface FolderPage {
  items: Folder[]
  limit: number
  offset: number
  has_more: boolean
}

export interface Asset {
  id: string
  space_id: string
  folder_id: string
  filename: string
  mime_type: SafeMime
  byte_size: number
  sha256: string
  width: number | null
  height: number | null
  focal_x: number | null
  focal_y: number | null
  public_release: boolean
  alt_text: string
  attribution: string
  version: number
  archived_at: number | null
  created_by: string
  created_ms: number
  updated_ms: number
}

export interface AssetPage {
  items: Asset[]
  limit: number
  offset: number
  has_more: boolean
}

export const PRESETS = ["thumb", "card", "hero"] as const
export type Preset = typeof PRESETS[number]

export interface AssetRef {
  asset_id: string
  alt_override?: string
  preset?: Preset
}

export interface Variant {
  preset: Preset
  fit: "contain" | "cover" | "crop"
  width: number
  height: number
}

export interface AssetUsage {
  source_entry_id: string
  source_revision_id: string
  field_path: string
  in_draft: boolean
  in_published: boolean
}

export interface UsagePage {
  items: AssetUsage[]
  has_more: boolean
}

export interface AssetUpdate {
  public_release?: boolean
  focal_x?: number
  focal_y?: number
  version: number
  alt_text?: string
  attribution?: string
  filename?: string
  folder_id?: string
}

export class MediaError extends Error {
  status: number
  code: string

  constructor(status: number, code: string, message: string) {
    super(message)
    this.status = status
    this.code = code
  }
}

export function isImageMime(mime: string): boolean {
  return mime === "image/png" || mime === "image/jpeg" || mime === "image/webp"
}

export function isSafeMime(mime: string): mime is SafeMime {
  return (SAFE_MIMES as readonly string[]).includes(mime)
}

export function inferMimeType(file: File): string {
  if (file.type && file.type.trim().length > 0) return file.type.trim()
  const lower = file.name.toLowerCase()
  if (lower.endsWith(".png")) return "image/png"
  if (lower.endsWith(".jpg") || lower.endsWith(".jpeg")) return "image/jpeg"
  if (lower.endsWith(".webp")) return "image/webp"
  if (lower.endsWith(".pdf")) return "application/pdf"
  if (lower.endsWith(".svg")) return "image/svg+xml"
  if (lower.endsWith(".html") || lower.endsWith(".htm")) return "text/html"
  return "application/octet-stream"
}

export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`
}

export function mimeBadge(mime: SafeMime): string {
  switch (mime) {
    case "image/png": return "PNG"
    case "image/jpeg": return "JPEG"
    case "image/webp": return "WebP"
    case "application/pdf": return "PDF"
  }
}

async function parseErrorCode(response: Response): Promise<string> {
  try {
    const body = await response.json()
    return typeof body?.error?.code === "string" ? body.error.code : ""
  } catch {
    return ""
  }
}

function parseJsonCode(text: string): string {
  try {
    const body = JSON.parse(text)
    return typeof body?.error?.code === "string" ? body.error.code : ""
  } catch {
    return ""
  }
}

const FOLDER_PAGE_LIMIT = 100

export function mediaClient(token: string, session: AbortSignal, unauthorized: () => void) {
  async function requestJson<T>(
    path: string,
    signal: AbortSignal,
    method: "GET" | "POST" | "PATCH" = "GET",
    body?: object,
  ): Promise<T> {
    const combined = AbortSignal.any([session, signal])
    const response = await managementRequest(token, combined, path, body, method)
    combined.throwIfAborted()
    if (response.ok) return response.json()
    const code = await parseErrorCode(response)
    switch (response.status) {
      case 401:
        unauthorized()
        throw new MediaError(401, code || "unauthorized", "Sign in again.")
      case 403:
        throw new MediaError(403, code || "forbidden", "Permission denied. Ask an administrator for Manage media access.")
      case 404:
        throw new MediaError(404, code || "not_found", "Folder or asset is unavailable or you do not have access to it.")
      case 409:
        throw new MediaError(409, code || "conflict", "This item changed elsewhere or already exists.")
      case 413:
        throw new MediaError(413, code || "body_too_large", "File is too large for this server.")
      case 415:
        throw new MediaError(415, code || "unsupported_media_type", "Unsupported or mismatched file type. Only PNG, JPEG, WebP, and PDF files are accepted.")
      case 400:
        throw new MediaError(400, code || "bad_request", "Check your input and try again.")
      case 429:
        throw new MediaError(429, code || "rate_limited", "Too many requests. Wait five seconds and try again.")
      default:
        throw new MediaError(response.status, code || "internal_error", "The service could not complete the request. Refresh and try again.")
    }
  }

  async function listAllFolders(signal: AbortSignal): Promise<Folder[]> {
    const all: Folder[] = []
    for (let offset = 0; ; offset += FOLDER_PAGE_LIMIT) {
      const params = new URLSearchParams({ limit: String(FOLDER_PAGE_LIMIT), offset: String(offset) })
      const page = await requestJson<FolderPage>(`folders?${params}`, signal)
      all.push(...page.items)
      if (!page.has_more || page.items.length < FOLDER_PAGE_LIMIT) return all
    }
  }

  function createFolder(name: string, parent_id: string | null, signal: AbortSignal): Promise<Folder> {
    return requestJson<Folder>("folders", signal, "POST", { name, parent_id })
  }

  function listAssets(
    params: { folder_id?: string, q?: string, limit: number, offset: number },
    signal: AbortSignal,
  ): Promise<AssetPage> {
    const qs = new URLSearchParams({
      limit: String(params.limit),
      offset: String(params.offset),
    })
    if (params.folder_id) qs.set("folder_id", params.folder_id)
    if (params.q && params.q.trim().length > 0) qs.set("q", params.q.trim())
    return requestJson<AssetPage>(`assets?${qs}`, signal)
  }

  function getAsset(id: string, signal: AbortSignal): Promise<Asset> {
    return requestJson<Asset>(`assets/${encodeURIComponent(id)}`, signal)
  }

  function updateAsset(id: string, patch: AssetUpdate, signal: AbortSignal): Promise<Asset> {
    return requestJson<Asset>(`assets/${encodeURIComponent(id)}`, signal, "PATCH", patch)
  }

  function archiveAsset(id: string, version: number, signal: AbortSignal): Promise<Asset> {
    return requestJson<Asset>(`assets/${encodeURIComponent(id)}/archive`, signal, "POST", { version })
  }

  function getUsage(id: string, offset: number, signal: AbortSignal) {
    return requestJson<UsagePage>(`assets/${encodeURIComponent(id)}/usage?scope=active&limit=10&offset=${offset}`, signal)
  }

  function getVariants(id: string, signal: AbortSignal) {
    return requestJson<{ variants: Variant[], source_version: number }>(`assets/${encodeURIComponent(id)}/variants`, signal)
  }

  async function fetchContent(id: string, expectedMime: SafeMime, signal: AbortSignal, preset?: Preset): Promise<Blob> {
    const path = preset ? "variants/" + encodeURIComponent(preset) : "content"
    const combined = AbortSignal.any([session, signal, AbortSignal.timeout(30_000)])
    const response = await fetch(`/v1/manage/assets/${encodeURIComponent(id)}/${path}`, {
      method: "GET",
      headers: { Authorization: "Bearer " + token },
      credentials: "omit",
      mode: "same-origin",
      redirect: "error",
      cache: "no-store",
      signal: combined,
    })
    combined.throwIfAborted()
    if (!response.ok) {
      const code = await parseErrorCode(response)
      if (response.status === 401) {
        unauthorized()
        throw new MediaError(401, code || "unauthorized", "Sign in again.")
      }
      if (response.status === 403) {
        throw new MediaError(403, code || "forbidden", "Permission denied for this asset.")
      }
      if (response.status === 404) {
        throw new MediaError(404, code || "not_found", "Asset content is unavailable.")
      }
      throw new MediaError(response.status, code || "download_failed", "Could not load asset content.")
    }
    const bytes = await response.arrayBuffer()
    combined.throwIfAborted()
    const headerMime = (response.headers.get("content-type") ?? "").split(";")[0].trim().toLowerCase()
    if (!isSafeMime(headerMime) || (preset ? !isImageMime(headerMime) : headerMime !== expectedMime)) {
      throw new MediaError(415, "unexpected_type", "Unexpected media type.")
    }
    return new Blob([bytes], { type: headerMime })
  }

  function uploadAsset(params: {
    folder_id: string
    file: File
    alt_text?: string
    attribution?: string
    onProgress: (loaded: number, total: number) => void
    signal: AbortSignal
  }): Promise<Asset> {
    const combined = AbortSignal.any([session, params.signal])
    return new Promise<Asset>((resolve, reject) => {
      if (combined.aborted) {
        reject(new DOMException("Upload canceled.", "AbortError"))
        return
      }
      const qs = new URLSearchParams({
        folder_id: params.folder_id,
        filename: params.file.name || "upload",
      })
      if (params.alt_text) qs.set("alt_text", params.alt_text)
      if (params.attribution) qs.set("attribution", params.attribution)

      const xhr = new XMLHttpRequest()
      const onAbort = () => xhr.abort()
      combined.addEventListener("abort", onAbort, { once: true })
      const cleanup = () => combined.removeEventListener("abort", onAbort)

      xhr.open("POST", `/v1/manage/assets?${qs}`, true)
      xhr.withCredentials = false
      xhr.responseType = "text"
      xhr.setRequestHeader("Authorization", "Bearer " + token)
      xhr.setRequestHeader("Accept", "application/json")
      xhr.setRequestHeader("Content-Type", inferMimeType(params.file))

      xhr.upload.onprogress = event => {
        if (combined.aborted) return
        const total = event.lengthComputable && event.total > 0 ? event.total : params.file.size
        params.onProgress(event.loaded, total)
      }

      xhr.onabort = () => {
        cleanup()
        reject(new DOMException("Upload canceled.", "AbortError"))
      }

      xhr.onerror = () => {
        cleanup()
        if (combined.aborted) {
          reject(new DOMException("Upload canceled.", "AbortError"))
          return
        }
        reject(new MediaError(0, "network_error", "Upload interrupted. Check your connection or file size and try again."))
      }

      xhr.onload = () => {
        cleanup()
        if (combined.aborted) {
          reject(new DOMException("Upload canceled.", "AbortError"))
          return
        }
        const text = xhr.responseText ?? ""
        if (xhr.status >= 200 && xhr.status < 300) {
          try {
            params.onProgress(params.file.size, params.file.size)
            resolve(JSON.parse(text) as Asset)
          } catch {
            reject(new MediaError(xhr.status, "invalid_response", "Server returned an unexpected upload response."))
          }
          return
        }
        const code = parseJsonCode(text)
        switch (xhr.status) {
          case 401:
            unauthorized()
            reject(new MediaError(401, code || "unauthorized", "Sign in again."))
            return
          case 403:
            reject(new MediaError(403, code || "forbidden", "Permission denied (403). You cannot upload to this folder."))
            return
          case 404:
            reject(new MediaError(404, code || "not_found", "Upload target folder is unavailable or access was revoked."))
            return
          case 408:
            reject(new MediaError(408, code || "request_timeout", "Upload timed out. Check your connection and try again."))
            return
          case 413:
            reject(new MediaError(413, code || "body_too_large", "File exceeds the maximum upload size limit (413)."))
            return
          case 415:
            reject(new MediaError(415, code || "unsupported_media_type", "Unsupported or mismatched file type (415). Only valid PNG, JPEG, WebP, and PDF files are accepted."))
            return
          case 400:
            reject(new MediaError(400, code || "bad_request", "Upload rejected (400). Check that the file is not empty and the filename is valid."))
            return
          case 429:
            reject(new MediaError(429, code || "rate_limited", "Too many requests. Wait five seconds and try again."))
            return
          default:
            reject(new MediaError(xhr.status, code || "upload_failed", `Upload failed (${xhr.status}). Try again.`))
        }
      }

      xhr.send(params.file)
    })
  }

  return {
    signal: session,
    listAllFolders,
    createFolder,
    listAssets,
    getAsset,
    updateAsset,
    archiveAsset,
    getUsage,
    getVariants,
    fetchContent,
    uploadAsset,
  }
}

export type MediaClient = ReturnType<typeof mediaClient>
