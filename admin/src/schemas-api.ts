import { managementRequest } from "./api"

export type TextFormat = "plain" | "slug" | "url"

export interface TextConstraints {
  format?: TextFormat
  min_length?: number
  max_length?: number
}

export interface IntegerConstraints {
  min?: number
  max?: number
}

export interface EnumConstraints {
  values?: string[]
}

export interface RecordConstraints {
  fields?: PermittedField[]
}

export interface PartKindDescription {
  kind: string
  label: string
  help: string
  min_count?: number
  max_count?: number
  fields: PermittedField[]
}

export interface CompositionConstraints {
  min_items?: number
  max_items?: number
  parts?: PartKindDescription[]
}

export interface AssetConstraints {
  allowed_mime_types?: string[]
  presets?: string[]
  required_alt?: boolean
}

export interface RichTextConstraints {
  blocks?: string[]
  marks?: string[]
  links?: boolean
  entry_links?: boolean
  allowed_types?: string[]
  max_depth?: number
  max_chars?: number
}

export interface EntryRefConstraints {
  allowed_types?: string[]
  multiple?: boolean
  min_items?: number
  max_items?: number
  reusable_only?: boolean
}

export interface PermittedField {
  key: string
  label: string
  help: string
  kind: string
  required: boolean
  public: boolean
  editable: boolean
  default?: unknown
  constraints: Record<string, unknown>
}

export interface PermittedSchema {
  type_key: string
  version: number
  label: string
  help: string
  reusable: boolean
  fields: PermittedField[]
}

export interface PermittedSchemaDetail extends PermittedSchema {
  available_versions: number[]
  policy_version: number
}

export interface SchemaListResponse {
  policy_version: number
  schemas: PermittedSchema[]
}

export class SchemasError extends Error {
  status: number
  code: string

  constructor(status: number, code: string, message: string) {
    super(message)
    this.status = status
    this.code = code
  }
}

interface CacheEntry<T> {
  etag: string
  data: T
}

export function schemasClient(token: string, session: AbortSignal, unauthorized: () => void) {
  const cache = new Map<string, CacheEntry<unknown>>()

  session.addEventListener("abort", () => {
    cache.clear()
  }, { once: true })

  async function fetchCached<T>(path: string, signal: AbortSignal): Promise<T> {
    const combined = AbortSignal.any([session, signal])
    const cached = cache.get(path) as CacheEntry<T> | undefined
    const extraHeaders = cached?.etag ? { "If-None-Match": cached.etag } : undefined

    const response = await managementRequest(token, combined, path, undefined, "GET", extraHeaders)
    combined.throwIfAborted()

    if (response.status === 304 && cached) {
      const nextEtag = response.headers.get("etag") ?? cached.etag
      cache.set(path, { etag: nextEtag, data: cached.data })
      return cached.data
    }

    if (response.ok) {
      const data = await response.json() as T
      const etag = response.headers.get("etag") ?? ""
      if (etag) cache.set(path, { etag, data })
      return data
    }

    let code = ""
    try {
      const body = await response.json()
      if (typeof body?.error?.code === "string") code = body.error.code
    } catch {
      // Ignore non-JSON error bodies.
    }

    switch (response.status) {
      case 401:
        cache.clear()
        unauthorized()
        throw new SchemasError(401, code || "unauthorized", "Sign in again.")
      case 403:
        throw new SchemasError(403, code || "forbidden", "Permission denied. You do not have access to schemas in this Space.")
      case 404:
        throw new SchemasError(404, code || "not_found", "This content type schema is unavailable or you do not have access to it.")
      case 429:
        throw new SchemasError(429, code || "rate_limited", "Too many requests. Wait five seconds and try again.")
      default:
        throw new SchemasError(response.status, code || "internal_error", "Could not load schema definitions. Refresh and try again.")
    }
  }

  function listSchemas(
    params: { entry_id?: string } = {},
    signal: AbortSignal,
  ): Promise<SchemaListResponse> {
    const qs = new URLSearchParams()
    if (params.entry_id) qs.set("entry_id", params.entry_id)
    const suffix = qs.toString() ? `?${qs}` : ""
    return fetchCached<SchemaListResponse>(`schemas${suffix}`, signal)
  }

  function getSchema(
    typeKey: string,
    params: { version?: number, entry_id?: string } = {},
    signal: AbortSignal,
  ): Promise<PermittedSchemaDetail> {
    const qs = new URLSearchParams()
    if (params.version !== undefined) qs.set("version", String(params.version))
    if (params.entry_id) qs.set("entry_id", params.entry_id)
    const suffix = qs.toString() ? `?${qs}` : ""
    return fetchCached<PermittedSchemaDetail>(`schemas/${encodeURIComponent(typeKey)}${suffix}`, signal)
  }

  function clearCache() {
    cache.clear()
  }

  return {
    signal: session,
    listSchemas,
    getSchema,
    clearCache,
  }
}

export type SchemasClient = ReturnType<typeof schemasClient>
