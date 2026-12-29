import type {
  CompositionConstraints,
  EntryRefConstraints,
  EnumConstraints,
  IntegerConstraints,
  PermittedField,
  PermittedSchema,
  RecordConstraints,
  RichTextConstraints,
  TextConstraints,
} from "./schemas-api"

export const SUPPORTED_FIELD_KINDS = new Set(["text", "integer", "boolean", "enum", "record"])

export function isSupportedFieldKind(kind: string): boolean {
  return SUPPORTED_FIELD_KINDS.has(kind)
}

export function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

export function hasOwn(obj: Record<string, unknown>, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(obj, key)
}

export function deepCloneJson<T>(value: T): T {
  if (value === null || typeof value !== "object") return value
  if (Array.isArray(value)) return value.map(item => deepCloneJson(item)) as unknown as T
  const out: Record<string, unknown> = {}
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    out[k] = deepCloneJson(v)
  }
  return out as T
}

/**
 * Exact structural equality that strictly distinguishes `false`, `0`, `""`, `null`, and `undefined` (omitted).
 */
export function deepEqualStrict(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true
  if (typeof a !== typeof b) return false
  if (a === null || b === null || typeof a !== "object") return false
  if (Array.isArray(a) !== Array.isArray(b)) return false
  if (Array.isArray(a) && Array.isArray(b)) {
    if (a.length !== b.length) return false
    for (let i = 0; i < a.length; i++) {
      if (!deepEqualStrict(a[i], b[i])) return false
    }
    return true
  }
  const objA = a as Record<string, unknown>
  const objB = b as Record<string, unknown>
  const keysA = Object.keys(objA).filter(k => objA[k] !== undefined)
  const keysB = Object.keys(objB).filter(k => objB[k] !== undefined)
  if (keysA.length !== keysB.length) return false
  for (const k of keysA) {
    if (!hasOwn(objB, k) || objB[k] === undefined) return false
    if (!deepEqualStrict(objA[k], objB[k])) return false
  }
  return true
}

// ---------------------------------------------------------------------------
// RFC 6901 JSON Pointer utilities
// ---------------------------------------------------------------------------

export function escapePointerToken(token: string): string {
  return token.replace(/~/g, "~0").replace(/\//g, "~1")
}

export function unescapePointerToken(token: string): string {
  return token.replace(/~1/g, "/").replace(/~0/g, "~")
}

export function joinPointer(base: string, token: string): string {
  return `${base}/${escapePointerToken(token)}`
}

export function parsePointer(pointer: string): string[] {
  if (!pointer) return []
  const normalized = pointer.startsWith("/") ? pointer.slice(1) : pointer
  if (!normalized) return []
  return normalized.split("/").map(unescapePointerToken)
}

export function pointerToDomId(pointer: string): string {
  let out = "field"
  for (let i = 0; i < pointer.length; i++) {
    const ch = pointer[i]!
    if (/[A-Za-z0-9-]/.test(ch)) {
      out += ch
    } else if (ch === "/") {
      out += "__"
    } else {
      out += `_x${ch.charCodeAt(0).toString(16)}_`
    }
  }
  return out
}

// ---------------------------------------------------------------------------
// Constraint accessors and human-readable constraint summaries
// ---------------------------------------------------------------------------

export function getTextConstraints(field: PermittedField): TextConstraints {
  const c = field.constraints as TextConstraints
  return {
    format: c.format === "slug" || c.format === "url" ? c.format : "plain",
    min_length: typeof c.min_length === "number" ? c.min_length : undefined,
    max_length: typeof c.max_length === "number" ? c.max_length : undefined,
  }
}

export function getIntegerConstraints(field: PermittedField): IntegerConstraints {
  const c = field.constraints as IntegerConstraints
  return {
    min: typeof c.min === "number" ? c.min : undefined,
    max: typeof c.max === "number" ? c.max : undefined,
  }
}

export function getEnumConstraints(field: PermittedField): EnumConstraints {
  const c = field.constraints as EnumConstraints
  return {
    values: Array.isArray(c.values) ? c.values.filter((v): v is string => typeof v === "string") : [],
  }
}

export function getRecordFields(field: PermittedField): PermittedField[] {
  const c = field.constraints as RecordConstraints
  return Array.isArray(c.fields) ? c.fields : []
}

export function describeFieldConstraints(field: PermittedField): string {
  const parts: string[] = []
  switch (field.kind) {
    case "text": {
      const c = getTextConstraints(field)
      if (c.format === "url") parts.push("URL (http:// or https://)")
      else if (c.format === "slug") parts.push("Slug (a-z, 0-9, _, -)")
      if (c.min_length !== undefined && c.max_length !== undefined) {
        parts.push(`${c.min_length}–${c.max_length} characters`)
      } else if (c.min_length !== undefined) {
        parts.push(`Min ${c.min_length} characters`)
      } else if (c.max_length !== undefined) {
        parts.push(`Max ${c.max_length} characters`)
      }
      break
    }
    case "integer": {
      const c = getIntegerConstraints(field)
      parts.push("Integer")
      if (c.min !== undefined && c.max !== undefined) {
        parts.push(`${c.min} to ${c.max}`)
      } else if (c.min !== undefined) {
        parts.push(`Min ${c.min}`)
      } else if (c.max !== undefined) {
        parts.push(`Max ${c.max}`)
      }
      break
    }
    case "boolean": {
      parts.push(field.required ? "Boolean (true or false)" : "Optional boolean (unset, false, or true)")
      break
    }
    case "enum": {
      const c = getEnumConstraints(field)
      if (c.values && c.values.length > 0) {
        parts.push(`Options: ${c.values.join(", ")}`)
      }
      break
    }
    case "record": {
      const sub = getRecordFields(field)
      parts.push(`Nested record (${sub.length} visible ${sub.length === 1 ? "field" : "fields"})`)
      break
    }
    case "composition": {
      const c = field.constraints as CompositionConstraints
      const names = Array.isArray(c.parts) ? c.parts.map(p => p.label || p.kind) : []
      if (names.length > 0) parts.push(`Parts: ${names.join(", ")}`)
      if (typeof c.min_items === "number" && typeof c.max_items === "number") {
        parts.push(`${c.min_items}–${c.max_items} items`)
      } else if (typeof c.min_items === "number") {
        parts.push(`Min ${c.min_items} items`)
      } else if (typeof c.max_items === "number") {
        parts.push(`Max ${c.max_items} items`)
      }
      break
    }
    case "rich_text": {
      const c = field.constraints as RichTextConstraints
      if (Array.isArray(c.blocks) && c.blocks.length > 0) parts.push(`Blocks: ${c.blocks.join(", ")}`)
      if (typeof c.max_chars === "number") parts.push(`Max ${c.max_chars} chars`)
      break
    }
    case "entry_ref": {
      const c = field.constraints as EntryRefConstraints
      parts.push(c.multiple ? "Multiple entry references" : "Single entry reference")
      if (Array.isArray(c.allowed_types) && c.allowed_types.length > 0) {
        parts.push(`Types: ${c.allowed_types.join(", ")}`)
      }
      if (c.reusable_only) parts.push("Reusable only")
      break
    }
    default: {
      parts.push(`Unsupported field kind "${field.kind}"`)
      break
    }
  }
  return parts.join(" · ")
}

// ---------------------------------------------------------------------------
// Schema grouping (latest version per type_key for creation)
// ---------------------------------------------------------------------------

export function latestSchemasByType(schemas: PermittedSchema[]): PermittedSchema[] {
  const byType = new Map<string, PermittedSchema>()
  for (const s of schemas) {
    const existing = byType.get(s.type_key)
    if (!existing || s.version > existing.version) {
      byType.set(s.type_key, s)
    }
  }
  return Array.from(byType.values()).sort((a, b) => a.label.localeCompare(b.label) || a.type_key.localeCompare(b.type_key))
}

// ---------------------------------------------------------------------------
// Draft Form State: initialization, mutation, serialization, dirty comparison
// ---------------------------------------------------------------------------

export interface DraftContentState {
  /** Editable and preserved values mirroring the content JSON structure. */
  values: Record<string, unknown>
  /** Raw string values for integer fields keyed by RFC 6901 pointer (e.g. "/content/reading_minutes"). */
  rawIntegers: Record<string, string>
}

function initRecordForCreate(
  fields: PermittedField[],
  basePath: string,
  rawIntegers: Record<string, string>,
): Record<string, unknown> {
  const obj: Record<string, unknown> = {}
  for (const field of fields) {
    const ptr = joinPointer(basePath, field.key)
    if (!field.editable) continue

    if (field.default !== undefined) {
      if (field.kind === "integer" && typeof field.default === "number") {
        rawIntegers[ptr] = String(field.default)
        obj[field.key] = field.default
      } else {
        obj[field.key] = deepCloneJson(field.default)
      }
      continue
    }

    switch (field.kind) {
      case "boolean":
        if (field.required) obj[field.key] = false
        break
      case "record":
        if (field.required) {
          obj[field.key] = initRecordForCreate(getRecordFields(field), ptr, rawIntegers)
        }
        break
      case "composition": {
        const c = field.constraints as CompositionConstraints
        const minItems = typeof c.min_items === "number" ? c.min_items : 0
        if (field.required && minItems === 0) {
          obj[field.key] = []
        }
        break
      }
      default:
        break
    }
  }
  return obj
}

export function buildInitialDraftForCreate(schema: PermittedSchema): DraftContentState {
  const rawIntegers: Record<string, string> = {}
  const values = initRecordForCreate(schema.fields, "/content", rawIntegers)
  return { values, rawIntegers }
}

function extractRawIntegers(
  fields: PermittedField[],
  obj: Record<string, unknown>,
  basePath: string,
  rawIntegers: Record<string, string>,
) {
  for (const field of fields) {
    const ptr = joinPointer(basePath, field.key)
    if (!hasOwn(obj, field.key)) continue
    const val = obj[field.key]
    if (field.kind === "integer") {
      if (typeof val === "number" || typeof val === "string") {
        rawIntegers[ptr] = String(val)
      }
    } else if (field.kind === "record" && isPlainObject(val)) {
      extractRawIntegers(getRecordFields(field), val, ptr, rawIntegers)
    }
  }
}

export function buildInitialDraftFromEntry(
  schema: PermittedSchema,
  entryContent: Record<string, unknown>,
): DraftContentState {
  const values = deepCloneJson(isPlainObject(entryContent) ? entryContent : {})
  const rawIntegers: Record<string, string> = {}
  extractRawIntegers(schema.fields, values, "/content", rawIntegers)
  return { values, rawIntegers }
}

/**
 * Immutably read a value at a relative path of keys inside `obj`.
 */
export function getValueAtKeys(obj: Record<string, unknown>, keys: string[]): { present: boolean, value: unknown } {
  let cursor: unknown = obj
  for (const key of keys) {
    if (!isPlainObject(cursor) || !hasOwn(cursor, key)) {
      return { present: false, value: undefined }
    }
    cursor = cursor[key]
  }
  return { present: true, value: cursor }
}

/**
 * Immutably set or unset (delete) a value at a relative path of keys inside `obj`.
 * Passing `present: false` removes the key (cleanly distinguishing unset from `false`, `0`, or `""`).
 */
export function updateValueAtKeys(
  obj: Record<string, unknown>,
  keys: string[],
  update: { present: true, value: unknown } | { present: false },
): Record<string, unknown> {
  if (keys.length === 0) return obj
  const [head, ...rest] = keys
  const next: Record<string, unknown> = { ...obj }
  if (rest.length === 0) {
    if (update.present) {
      next[head!] = update.value
    } else {
      delete next[head!]
    }
    return next
  }
  const existingChild = isPlainObject(obj[head!]) ? (obj[head!] as Record<string, unknown>) : {}
  const updatedChild = updateValueAtKeys(existingChild, rest, update)
  next[head!] = updatedChild
  return next
}

function parseIntegerRaw(raw: string | undefined): { present: false } | { present: true, value: unknown } {
  if (raw === undefined) return { present: false }
  const trimmed = raw.trim()
  if (trimmed === "") return { present: false }
  if (/^-?\d+$/.test(trimmed)) {
    const parsed = Number(trimmed)
    if (Number.isSafeInteger(parsed)) return { present: true, value: parsed }
    return { present: true, value: trimmed }
  }
  const asNum = Number(trimmed)
  if (Number.isFinite(asNum)) return { present: true, value: asNum }
  return { present: true, value: trimmed }
}

function serializeRecord(
  fields: PermittedField[],
  draftObj: Record<string, unknown> | undefined,
  rawIntegers: Record<string, string>,
  basePath: string,
): Record<string, unknown> {
  const out: Record<string, unknown> = {}
  const declaredKeys = new Set<string>()

  for (const field of fields) {
    declaredKeys.add(field.key)
    const ptr = joinPointer(basePath, field.key)

    // Non-editable (read-only) fields are omitted on both POST and PUT:
    // on POST, sending a read-only field fails 403 field_forbidden;
    // on PUT, omitting a read-only field tells the server to preserve its authoritative value.
    if (!field.editable) {
      continue
    }

    if (field.kind === "record") {
      const subFields = getRecordFields(field)
      const existingSub = draftObj && isPlainObject(draftObj[field.key])
        ? (draftObj[field.key] as Record<string, unknown>)
        : undefined
      const serializedSub = serializeRecord(subFields, existingSub, rawIntegers, ptr)
      const hasAnyValue = Object.keys(serializedSub).length > 0
      const hasReadOnlyExisting = existingSub !== undefined && subFields.some(sf => !sf.editable && hasOwn(existingSub, sf.key))
      if (field.required || hasAnyValue || hasReadOnlyExisting) {
        out[field.key] = serializedSub
      }
      continue
    }

    if (field.kind === "integer") {
      if (hasOwn(rawIntegers, ptr)) {
        const parsed = parseIntegerRaw(rawIntegers[ptr])
        if (parsed.present) out[field.key] = parsed.value
      } else if (draftObj && hasOwn(draftObj, field.key) && draftObj[field.key] !== undefined) {
        out[field.key] = draftObj[field.key]
      }
      continue
    }

    if (field.kind === "text" || field.kind === "boolean" || field.kind === "enum") {
      if (draftObj && hasOwn(draftObj, field.key) && draftObj[field.key] !== undefined) {
        out[field.key] = draftObj[field.key]
      }
      continue
    }

    // Unsupported or future field kinds (composition, rich_text, entry_ref, unknown kinds):
    // preserve exact deep-cloned value untouched without stripping or coercing!
    if (draftObj && hasOwn(draftObj, field.key) && draftObj[field.key] !== undefined) {
      out[field.key] = deepCloneJson(draftObj[field.key])
    }
  }

  // Preserve any unknown extra properties returned by the server on round-trip without stripping them.
  if (draftObj) {
    for (const [key, value] of Object.entries(draftObj)) {
      if (!declaredKeys.has(key) && value !== undefined) {
        out[key] = deepCloneJson(value)
      }
    }
  }

  return out
}

export function serializeContentForSubmit(
  schema: PermittedSchema,
  draft: DraftContentState,
): Record<string, unknown> {
  return serializeRecord(schema.fields, draft.values, draft.rawIntegers, "/content")
}

export interface FormSnapshot {
  title: string
  slug: string
  content: Record<string, unknown>
  rawIntegers: Record<string, string>
}

export function buildComparableSnapshot(
  schema: PermittedSchema,
  title: string,
  slug: string,
  draft: DraftContentState,
): FormSnapshot {
  const normalizedRawInts: Record<string, string> = {}
  for (const [k, v] of Object.entries(draft.rawIntegers)) {
    const trimmed = v.trim()
    if (trimmed !== "") normalizedRawInts[k] = trimmed
  }
  return {
    title,
    slug,
    content: serializeContentForSubmit(schema, draft),
    rawIntegers: normalizedRawInts,
  }
}

export function isSnapshotDirty(baseline: FormSnapshot | null, current: FormSnapshot | null): boolean {
  if (!baseline || !current) return false
  if (baseline.title !== current.title) return true
  if (baseline.slug !== current.slug) return true
  if (!deepEqualStrict(baseline.content, current.content)) return true
  if (!deepEqualStrict(baseline.rawIntegers, current.rawIntegers)) return true
  return false
}

// ---------------------------------------------------------------------------
// Schema field lookup by RFC 6901 JSON Pointer & friendly error messages
// ---------------------------------------------------------------------------

export interface ResolvedFieldTarget {
  pointer: string
  label: string
  field?: PermittedField
  domId: string
}

function collectFieldTargets(
  fields: PermittedField[],
  basePath: string,
  labelPrefix: string[],
  out: Map<string, ResolvedFieldTarget>,
) {
  for (const field of fields) {
    const ptr = joinPointer(basePath, field.key)
    const fullLabel = [...labelPrefix, field.label].join(" / ")
    out.set(ptr, {
      pointer: ptr,
      label: fullLabel,
      field,
      domId: pointerToDomId(ptr),
    })
    if (field.kind === "record") {
      collectFieldTargets(getRecordFields(field), ptr, [...labelPrefix, field.label], out)
    }
  }
}

export function buildFieldTargetIndex(schema: PermittedSchema): Map<string, ResolvedFieldTarget> {
  const index = new Map<string, ResolvedFieldTarget>()
  index.set("/title", { pointer: "/title", label: "Entry title", domId: pointerToDomId("/title") })
  index.set("/slug", { pointer: "/slug", label: "Slug", domId: pointerToDomId("/slug") })
  index.set("/type_key", { pointer: "/type_key", label: "Content type", domId: pointerToDomId("/type_key") })
  collectFieldTargets(schema.fields, "/content", [], index)
  return index
}

/**
 * Resolve a server RFC 6901 JSON Pointer to the exact known field or its nearest ancestor field.
 */
export function matchPointerTarget(
  index: Map<string, ResolvedFieldTarget>,
  rawPath: string,
  code: string,
): ResolvedFieldTarget | null {
  if (rawPath && index.has(rawPath)) {
    return index.get(rawPath)!
  }
  if (!rawPath && code === "duplicate_slug") {
    return index.get("/slug") ?? null
  }
  if (!rawPath) return null

  const tokens = parsePointer(rawPath)
  for (let len = tokens.length - 1; len >= 1; len--) {
    const candidate = "/" + tokens.slice(0, len).map(escapePointerToken).join("/")
    if (index.has(candidate)) {
      return index.get(candidate)!
    }
  }
  return null
}

export function humanizeValidationMessage(code: string, field?: PermittedField, fallback?: string): string {
  switch (code) {
    case "missing_required":
      return "This field is required."
    case "null_not_allowed":
      return "Null values are not allowed."
    case "invalid_type":
      if (field?.kind === "integer") return "Enter a whole integer number."
      if (field?.kind === "boolean") return "Choose true or false."
      return "Enter a valid value for this field type."
    case "too_short": {
      const min = field ? getTextConstraints(field).min_length : undefined
      return min !== undefined ? `Enter at least ${min} ${min === 1 ? "character" : "characters"}.` : "Value is too short."
    }
    case "too_long": {
      const max = field ? getTextConstraints(field).max_length : undefined
      return max !== undefined ? `Enter at most ${max} characters.` : "Value is too long."
    }
    case "invalid_format": {
      const fmt = field ? getTextConstraints(field).format : undefined
      if (fmt === "url") return "Enter a valid http:// or https:// URL."
      if (fmt === "slug") return "Use only lowercase letters, digits, underscores, and hyphens."
      return "Value does not match the required format."
    }
    case "out_of_range": {
      const c = field ? getIntegerConstraints(field) : {}
      if (c.min !== undefined && c.max !== undefined) return `Enter an integer between ${c.min} and ${c.max}.`
      if (c.min !== undefined) return `Enter an integer of at least ${c.min}.`
      if (c.max !== undefined) return `Enter an integer of at most ${c.max}.`
      return "Value is outside the allowed range."
    }
    case "invalid_enum_value":
      return "Select one of the allowed options."
    case "field_forbidden":
      return "You do not have permission to edit this field."
    case "duplicate_slug":
      return "Another sibling Entry already uses this slug. Choose a different slug."
    case "invalid_draft":
      return "Check the entry title, slug, and content values."
    case "unknown_schema":
      return "This content type or schema version is not registered."
    case "unknown_property":
      return "This property is not declared in the content schema."
    case "too_few_items":
      return "Add more items to satisfy the minimum count."
    case "too_many_items":
      return "Remove items to stay within the maximum count."
    case "invalid_entry_ref":
      return "Referenced entry is unavailable or invalid."
    case "disallowed_target_type":
      return "Referenced entry type is not allowed for this field."
    case "non_reusable_target":
      return "Referenced entry must be a reusable content type."
    default:
      return fallback || `Validation error (${code || "invalid"}).`
  }
}

export function findUnknownKeys(
  schema: PermittedSchema,
  values: Record<string, unknown>,
): { pointer: string, key: string, value: unknown }[] {
  const out: { pointer: string, key: string, value: unknown }[] = []

  function walk(fields: PermittedField[], obj: Record<string, unknown>, basePath: string) {
    const known = new Set(fields.map(f => f.key))
    for (const [k, v] of Object.entries(obj)) {
      if (v === undefined) continue
      const ptr = joinPointer(basePath, k)
      if (!known.has(k)) {
        out.push({ pointer: ptr, key: k, value: v })
      }
    }
    for (const field of fields) {
      if (field.kind === "record" && isPlainObject(obj[field.key])) {
        walk(getRecordFields(field), obj[field.key] as Record<string, unknown>, joinPointer(basePath, field.key))
      }
    }
  }

  walk(schema.fields, values, "/content")
  return out
}
