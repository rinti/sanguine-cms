import {
  asCompositionParts,
  getCompositionConstraints,
  getEntryRefConstraints,
  getRichTextConstraints,
  getValueAtPath,
  updateValueAtPath,
  type PathSegment,
} from "./composer-state"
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

export { getValueAtPath, updateValueAtPath, type PathSegment }

export const SUPPORTED_FIELD_KINDS = new Set([
  "text",
  "integer",
  "boolean",
  "enum",
  "record",
  "composition",
  "rich_text",
  "entry_ref",
  "asset",
])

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
      if (names.length > 0) parts.push(`Allowed parts: ${names.join(", ")}`)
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
      if (Array.isArray(c.marks) && c.marks.length > 0) parts.push(`Marks: ${c.marks.join(", ")}`)
      if (c.links) parts.push("External links")
      if (c.entry_links) parts.push("Entry links")
      if (typeof c.max_depth === "number") parts.push(`Max depth ${c.max_depth}`)
      if (typeof c.max_chars === "number") parts.push(`Max ${c.max_chars} chars`)
      break
    }
    case "entry_ref": {
      const c = field.constraints as EntryRefConstraints
      parts.push(c.multiple ? "Multiple entry references" : "Single entry reference")
      if (c.multiple && typeof c.min_items === "number" && typeof c.max_items === "number") {
        parts.push(`${c.min_items}–${c.max_items} entries`)
      } else if (c.multiple && typeof c.max_items === "number") {
        parts.push(`Max ${c.max_items} entries`)
      }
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
  /**
   * Raw string values for integer fields keyed by stable key:
   * - outside compositions: RFC 6901 pointer (e.g. "/content/reading_minutes")
   * - inside a composition Part: `@part:${part.id}/${fieldKey}` so integer input survives moves!
   */
  rawIntegers: Record<string, string>
}

export function joinRawIntegerKey(rawBase: string, key: string): string {
  return joinPointer(rawBase, key)
}

function initRecordForCreate(
  fields: PermittedField[],
  rawBase: string,
  rawIntegers: Record<string, string>,
): Record<string, unknown> {
  const obj: Record<string, unknown> = {}
  for (const field of fields) {
    const rawKey = joinRawIntegerKey(rawBase, field.key)
    if (!field.editable) continue

    if (field.default !== undefined) {
      if (field.kind === "integer" && typeof field.default === "number") {
        rawIntegers[rawKey] = String(field.default)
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
          obj[field.key] = initRecordForCreate(getRecordFields(field), rawKey, rawIntegers)
        }
        break
      case "composition": {
        if (field.required) {
          obj[field.key] = []
        }
        break
      }
      case "rich_text": {
        if (field.required) {
          const c = getRichTextConstraints(field)
          const first = c.blocks && c.blocks.length > 0 ? c.blocks[0]! : "paragraph"
          obj[field.key] = {
            version: 1,
            blocks: first === "heading"
              ? [{ type: "heading", level: 2, children: [{ type: "text", text: "" }] }]
              : [{ type: "paragraph", children: [{ type: "text", text: "" }] }],
          }
        }
        break
      }
      case "entry_ref": {
        const c = getEntryRefConstraints(field)
        if (field.required && c.multiple) {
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
  rawBase: string,
  rawIntegers: Record<string, string>,
) {
  for (const field of fields) {
    const rawKey = joinRawIntegerKey(rawBase, field.key)
    if (!hasOwn(obj, field.key)) continue
    const val = obj[field.key]
    if (field.kind === "integer") {
      if (typeof val === "number" || typeof val === "string") {
        rawIntegers[rawKey] = String(val)
      }
    } else if (field.kind === "record" && isPlainObject(val)) {
      extractRawIntegers(getRecordFields(field), val, rawKey, rawIntegers)
    } else if (field.kind === "composition" && Array.isArray(val)) {
      const c = getCompositionConstraints(field)
      const partKindMap = new Map((c.parts ?? []).map(p => [p.kind, p]))
      for (const item of val) {
        if (!isPlainObject(item)) continue
        const partId = typeof item.id === "string" ? item.id : ""
        const kind = typeof item.kind === "string" ? item.kind : ""
        const pk = partKindMap.get(kind)
        if (pk && isPlainObject(item.value) && partId) {
          extractRawIntegers(pk.fields, item.value, `@part:${partId}`, rawIntegers)
        }
      }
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
export function getValueAtKeys(obj: Record<string, unknown>, keys: PathSegment[]): { present: boolean, value: unknown } {
  return getValueAtPath(obj, keys)
}

/**
 * Immutably set or unset (delete) a value at a relative path of keys inside `obj`.
 * Passing `present: false` removes the key (cleanly distinguishing unset from `false`, `0`, or `""`).
 */
export function updateValueAtKeys(
  obj: Record<string, unknown>,
  keys: PathSegment[],
  update: { present: true, value: unknown } | { present: false },
): Record<string, unknown> {
  return updateValueAtPath(obj, keys, update)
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

function serializeComposition(
  field: PermittedField,
  rawList: unknown,
  rawIntegers: Record<string, string>,
): unknown[] {
  if (!Array.isArray(rawList)) return []
  const c = getCompositionConstraints(field)
  const partKindMap = new Map((c.parts ?? []).map(p => [p.kind, p]))

  return rawList.map(item => {
    if (!isPlainObject(item)) return deepCloneJson(item)
    const kind = typeof item.kind === "string" ? item.kind : ""
    const partId = typeof item.id === "string" ? item.id : ""
    const pk = partKindMap.get(kind)
    if (!pk || !isPlainObject(item.value)) {
      return deepCloneJson(item)
    }
    const rawBase = partId ? `@part:${partId}` : `@part:anon`
    const serializedVal = serializeRecord(pk.fields, item.value, rawIntegers, rawBase)
    const out: Record<string, unknown> = {}
    if (partId) out.id = partId
    out.kind = kind
    out.value = serializedVal
    return out
  })
}

function serializeRecord(
  fields: PermittedField[],
  draftObj: Record<string, unknown> | undefined,
  rawIntegers: Record<string, string>,
  rawBase: string,
): Record<string, unknown> {
  const out: Record<string, unknown> = {}
  const declaredKeys = new Set<string>()

  for (const field of fields) {
    declaredKeys.add(field.key)
    const rawKey = joinRawIntegerKey(rawBase, field.key)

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
      const serializedSub = serializeRecord(subFields, existingSub, rawIntegers, rawKey)
      const hasAnyValue = Object.keys(serializedSub).length > 0
      const hasReadOnlyExisting = existingSub !== undefined && subFields.some(sf => !sf.editable && hasOwn(existingSub, sf.key))
      if (field.required || hasAnyValue || hasReadOnlyExisting) {
        out[field.key] = serializedSub
      }
      continue
    }

    if (field.kind === "composition") {
      if (draftObj && hasOwn(draftObj, field.key) && draftObj[field.key] !== undefined) {
        out[field.key] = serializeComposition(field, draftObj[field.key], rawIntegers)
      }
      continue
    }

    if (field.kind === "integer") {
      if (hasOwn(rawIntegers, rawKey)) {
        const parsed = parseIntegerRaw(rawIntegers[rawKey])
        if (parsed.present) out[field.key] = parsed.value
      } else if (draftObj && hasOwn(draftObj, field.key) && draftObj[field.key] !== undefined) {
        const existing = draftObj[field.key]
        if (typeof existing === "string") {
          const parsed = parseIntegerRaw(existing)
          if (parsed.present) out[field.key] = parsed.value
        } else {
          out[field.key] = existing
        }
      }
      continue
    }

    if (
      field.kind === "text" ||
      field.kind === "boolean" ||
      field.kind === "enum" ||
      field.kind === "asset" ||
      field.kind === "rich_text" ||
      field.kind === "entry_ref"
    ) {
      if (draftObj && hasOwn(draftObj, field.key) && draftObj[field.key] !== undefined) {
        out[field.key] = deepCloneJson(draftObj[field.key])
      }
      continue
    }

    // Unsupported or future field kinds (unknown kinds):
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

function collectRichTextTargets(
  field: PermittedField,
  value: unknown,
  basePtr: string,
  fullLabel: string,
  out: Map<string, ResolvedFieldTarget>,
) {
  if (!isPlainObject(value) || !Array.isArray(value.blocks)) return
  const blocks = value.blocks
  for (let b = 0; b < blocks.length; b++) {
    const block = blocks[b]
    const blockPtr = `${basePtr}/blocks/${b}`
    out.set(blockPtr, {
      pointer: blockPtr,
      label: `${fullLabel} / Block #${b + 1}`,
      field,
      domId: pointerToDomId(blockPtr),
    })
    if (isPlainObject(block) && Array.isArray(block.children)) {
      if (block.type === "paragraph" || block.type === "heading") {
        for (let c = 0; c < block.children.length; c++) {
          const child = block.children[c]
          const childPtr = `${blockPtr}/children/${c}`
          out.set(childPtr, {
            pointer: childPtr,
            label: `${fullLabel} / Block #${b + 1} / Segment #${c + 1}`,
            field,
            domId: pointerToDomId(childPtr),
          })
          if (isPlainObject(child) && child.type === "link") {
            out.set(`${childPtr}/href`, {
              pointer: `${childPtr}/href`,
              label: `${fullLabel} / Block #${b + 1} / Link URL`,
              field,
              domId: pointerToDomId(`${childPtr}/href`),
            })
          }
          if (isPlainObject(child) && child.type === "entry_link") {
            out.set(`${childPtr}/target_id`, {
              pointer: `${childPtr}/target_id`,
              label: `${fullLabel} / Block #${b + 1} / Entry link`,
              field,
              domId: pointerToDomId(`${childPtr}/target_id`),
            })
          }
        }
      }
    }
  }
}

function collectFieldTargets(
  fields: PermittedField[],
  valuesObj: Record<string, unknown> | undefined,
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
    const fieldVal = valuesObj && hasOwn(valuesObj, field.key) ? valuesObj[field.key] : undefined
    if (field.kind === "record") {
      collectFieldTargets(
        getRecordFields(field),
        isPlainObject(fieldVal) ? fieldVal : undefined,
        ptr,
        [...labelPrefix, field.label],
        out,
      )
    } else if (field.kind === "composition") {
      const c = getCompositionConstraints(field)
      const partKindMap = new Map((c.parts ?? []).map(p => [p.kind, p]))
      const parts = asCompositionParts(fieldVal)
      for (let i = 0; i < parts.length; i++) {
        const part = parts[i]!
        const partPtr = `${ptr}/${i}`
        const pk = partKindMap.get(part.kind)
        const partLabel = `${pk?.label ?? part.kind} #${i + 1}`
        out.set(partPtr, {
          pointer: partPtr,
          label: [...labelPrefix, field.label, partLabel].join(" / "),
          field,
          domId: pointerToDomId(partPtr),
        })
        if (pk) {
          collectFieldTargets(
            pk.fields,
            part.value,
            `${partPtr}/value`,
            [...labelPrefix, field.label, partLabel],
            out,
          )
        }
      }
    } else if (field.kind === "rich_text") {
      collectRichTextTargets(field, fieldVal, ptr, fullLabel, out)
    } else if (field.kind === "entry_ref" && Array.isArray(fieldVal)) {
      for (let i = 0; i < fieldVal.length; i++) {
        const itemPtr = `${ptr}/${i}`
        out.set(itemPtr, {
          pointer: itemPtr,
          label: `${fullLabel} / Item #${i + 1}`,
          field,
          domId: pointerToDomId(itemPtr),
        })
      }
    }
  }
}

export function buildFieldTargetIndex(
  schema: PermittedSchema,
  draftValues?: Record<string, unknown>,
): Map<string, ResolvedFieldTarget> {
  const index = new Map<string, ResolvedFieldTarget>()
  index.set("/title", { pointer: "/title", label: "Entry title", domId: pointerToDomId("/title") })
  index.set("/slug", { pointer: "/slug", label: "Slug", domId: pointerToDomId("/slug") })
  index.set("/type_key", { pointer: "/type_key", label: "Content type", domId: pointerToDomId("/type_key") })
  collectFieldTargets(schema.fields, draftValues, "/content", [], index)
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
    case "invalid_asset_ref":
      return "Media unavailable. Replace it or check your folder access."
    case "required_alt":
      return "Provide alternative text for this image."
    case "invalid_preset":
      return "Choose an allowed image variant."
    case "disallowed_mime_type":
      return "Choose media of an allowed type."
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
    case "part_kind_too_few":
      return "Add more parts of the required kind to meet the minimum count."
    case "part_kind_too_many":
      return "Remove extra parts of this kind to stay within the maximum count."
    case "unknown_part_kind":
      return "This part kind is not allowed in this composition."
    case "invalid_part_id":
      return "Part ID must contain only ASCII letters, digits, hyphens, or underscores."
    case "duplicate_part_id":
      return "Duplicate part ID detected within this revision."
    case "max_depth_exceeded":
      return "Nesting depth exceeds the maximum allowed limit."
    case "max_parts_exceeded":
      return "Total parts across this revision exceed the maximum allowed limit."
    case "invalid_href":
      return "Enter a valid external http:// or https:// URL."
    case "empty_link_children":
      return "Links must contain non-empty link text."
    case "feature_disabled":
      return "This rich text feature is disabled by the field schema."
    case "raw_markup_not_allowed":
      return "Raw HTML markup nodes are not allowed in structured rich text."
    case "max_chars_exceeded":
      return "Text exceeds the maximum character limit for this rich text field."
    case "nested_link":
      return "Links cannot be nested inside another link."
    case "invalid_child_type":
      return "Invalid rich text block or inline structure."
    case "unknown_node_type":
      return "Unrecognized rich text node type."
    case "unsupported_version":
      return "Unsupported rich text document version."
    case "unsorted_marks":
    case "duplicate_mark":
    case "unknown_mark":
      return "Invalid text formatting marks."
    case "invalid_entry_ref":
      return "Referenced entry is unavailable or not accessible."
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
