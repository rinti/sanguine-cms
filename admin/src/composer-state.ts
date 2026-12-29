import type {
  CompositionConstraints,
  EntryRefConstraints,
  PartKindDescription,
  PermittedField,
  RichTextConstraints,
} from "./schemas-api"

export const MAX_NESTING_DEPTH = 8
export const MAX_PARTS_PER_REVISION = 500

export type PathSegment = string | number

export interface CompositionPart {
  id: string
  kind: string
  value: Record<string, unknown>
}

export type PartControlFocus =
  | "header"
  | "move-up"
  | "move-down"
  | "drag"
  | "duplicate"
  | "delete"
  | "move-to"

export type FocusTarget =
  | { kind: "part", partId: string, control?: PartControlFocus }
  | { kind: "container-add", containerPointer: string }
  | { kind: "dom-id", domId: string }

export interface MoveTargetOption {
  containerPointer: string
  containerPath: PathSegment[]
  label: string
  depth: number
  itemCount: number
  maxItems?: number
  disabled: boolean
  reason?: string
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function deepClone<T>(value: T): T {
  if (value === null || typeof value !== "object") return value
  if (Array.isArray(value)) return value.map(item => deepClone(item)) as unknown as T
  const out: Record<string, unknown> = {}
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    out[k] = deepClone(v)
  }
  return out as T
}

function escapePtr(token: string): string {
  return token.replace(/~/g, "~0").replace(/\//g, "~1")
}

function joinPtr(base: string, token: string | number): string {
  return `${base}/${escapePtr(String(token))}`
}

export function getCompositionConstraints(field: PermittedField): CompositionConstraints {
  const c = field.constraints as CompositionConstraints
  return {
    min_items: typeof c.min_items === "number" ? c.min_items : undefined,
    max_items: typeof c.max_items === "number" ? c.max_items : undefined,
    parts: Array.isArray(c.parts) ? c.parts : [],
  }
}

export function getRichTextConstraints(field: PermittedField): RichTextConstraints {
  const c = field.constraints as RichTextConstraints
  return {
    blocks: Array.isArray(c.blocks) ? c.blocks.filter((b): b is string => typeof b === "string") : ["paragraph"],
    marks: Array.isArray(c.marks) ? c.marks.filter((m): m is string => typeof m === "string") : [],
    links: c.links === true,
    entry_links: c.entry_links === true,
    allowed_types: Array.isArray(c.allowed_types)
      ? c.allowed_types.filter((t): t is string => typeof t === "string")
      : [],
    max_depth: typeof c.max_depth === "number" ? c.max_depth : 8,
    max_chars: typeof c.max_chars === "number" ? c.max_chars : 50000,
  }
}

export function getEntryRefConstraints(field: PermittedField): EntryRefConstraints {
  const c = field.constraints as EntryRefConstraints
  return {
    allowed_types: Array.isArray(c.allowed_types)
      ? c.allowed_types.filter((t): t is string => typeof t === "string")
      : [],
    multiple: c.multiple === true,
    min_items: typeof c.min_items === "number" ? c.min_items : undefined,
    max_items: typeof c.max_items === "number" ? c.max_items : undefined,
    reusable_only: c.reusable_only === true,
  }
}

export function getSubRecordFields(field: PermittedField): PermittedField[] {
  const c = field.constraints as { fields?: PermittedField[] }
  return Array.isArray(c.fields) ? c.fields : []
}

export function isValidPartId(id: unknown): id is string {
  return typeof id === "string" && /^[A-Za-z0-9_-]{1,64}$/.test(id)
}

export function asCompositionParts(raw: unknown): CompositionPart[] {
  if (!Array.isArray(raw)) return []
  const out: CompositionPart[] = []
  for (const item of raw) {
    if (!isPlainObject(item)) continue
    const id = typeof item.id === "string" ? item.id : ""
    const kind = typeof item.kind === "string" ? item.kind : ""
    const value = isPlainObject(item.value) ? item.value : {}
    out.push({ id, kind, value })
  }
  return out
}

export function generateFreshPartId(usedIds: Set<string>): string {
  const bytes = new Uint8Array(6)
  for (let attempt = 0; attempt < 64; attempt++) {
    if (typeof crypto !== "undefined" && typeof crypto.getRandomValues === "function") {
      crypto.getRandomValues(bytes)
    } else {
      for (let i = 0; i < bytes.length; i++) bytes[i] = Math.floor(Math.random() * 256)
    }
    let hex = ""
    for (let i = 0; i < bytes.length; i++) {
      hex += bytes[i]!.toString(16).padStart(2, "0")
    }
    const candidate = `p_${hex}`
    if (!usedIds.has(candidate)) {
      usedIds.add(candidate)
      return candidate
    }
  }
  let fallback = 1
  while (usedIds.has(`p_${fallback}`)) fallback++
  const id = `p_${fallback}`
  usedIds.add(id)
  return id
}

export function walkParts(
  fields: PermittedField[],
  obj: Record<string, unknown>,
  onPart: (part: CompositionPart, partKind: PartKindDescription | undefined) => void,
) {
  for (const field of fields) {
    const val = obj[field.key]
    if (val === undefined) continue
    if (field.kind === "record" && isPlainObject(val)) {
      walkParts(getSubRecordFields(field), val, onPart)
    } else if (field.kind === "composition" && Array.isArray(val)) {
      const constraints = getCompositionConstraints(field)
      const partKindMap = new Map((constraints.parts ?? []).map(p => [p.kind, p]))
      for (const item of val) {
        if (!isPlainObject(item)) continue
        const part: CompositionPart = {
          id: typeof item.id === "string" ? item.id : "",
          kind: typeof item.kind === "string" ? item.kind : "",
          value: isPlainObject(item.value) ? item.value : {},
        }
        const pk = partKindMap.get(part.kind)
        onPart(part, pk)
        if (pk) {
          walkParts(pk.fields, part.value, onPart)
        }
      }
    }
  }
}

export function collectAllPartIds(fields: PermittedField[], values: Record<string, unknown>): Set<string> {
  const ids = new Set<string>()
  walkParts(fields, values, part => {
    if (part.id) ids.add(part.id)
  })
  return ids
}

export function countAllParts(fields: PermittedField[], values: Record<string, unknown>): number {
  let count = 0
  walkParts(fields, values, () => {
    count++
  })
  return count
}

export function countPartSubtree(partKind: PartKindDescription, partValue: Record<string, unknown>): number {
  let count = 1
  walkParts(partKind.fields, partValue, () => {
    count++
  })
  return count
}

/**
 * Measure maximum additional record/part nesting depth inside a Part's `value` object.
 * A leaf Part with no nested records/parts returns 0.
 * Placing this Part in a composition at `containerDepth` reaches depth `containerDepth + 1 + extraDepth`.
 */
export function measureRecordExtraDepth(fields: PermittedField[], obj: Record<string, unknown>): number {
  let maxExtra = 0
  for (const field of fields) {
    const val = obj[field.key]
    if (val === undefined) continue
    if (field.kind === "record" && isPlainObject(val)) {
      const childDepth = 1 + measureRecordExtraDepth(getSubRecordFields(field), val)
      if (childDepth > maxExtra) maxExtra = childDepth
    } else if (field.kind === "composition" && Array.isArray(val)) {
      const constraints = getCompositionConstraints(field)
      const partKindMap = new Map((constraints.parts ?? []).map(p => [p.kind, p]))
      for (const item of val) {
        if (!isPlainObject(item)) continue
        const kind = typeof item.kind === "string" ? item.kind : ""
        const pk = partKindMap.get(kind)
        const pv = isPlainObject(item.value) ? item.value : {}
        const childDepth = 1 + (pk ? measureRecordExtraDepth(pk.fields, pv) : 0)
        if (childDepth > maxExtra) maxExtra = childDepth
      }
    }
  }
  return maxExtra
}

export function createInitialRecordForFields(
  fields: PermittedField[],
  usedIds: Set<string>,
): Record<string, unknown> {
  const out: Record<string, unknown> = {}
  for (const field of fields) {
    if (!field.editable) continue
    if (field.default !== undefined) {
      out[field.key] = deepClone(field.default)
      continue
    }
    switch (field.kind) {
      case "boolean":
        if (field.required) out[field.key] = false
        break
      case "record":
        if (field.required) {
          out[field.key] = createInitialRecordForFields(getSubRecordFields(field), usedIds)
        }
        break
      case "composition": {
        const c = getCompositionConstraints(field)
        const minItems = c.min_items ?? 0
        if (field.required && minItems === 0) {
          out[field.key] = []
        }
        break
      }
      case "rich_text": {
        if (field.required) {
          const c = getRichTextConstraints(field)
          const firstBlock = (c.blocks && c.blocks.length > 0) ? c.blocks[0]! : "paragraph"
          if (firstBlock === "heading") {
            out[field.key] = {
              version: 1,
              blocks: [{ type: "heading", level: 2, children: [{ type: "text", text: "" }] }],
            }
          } else {
            out[field.key] = {
              version: 1,
              blocks: [{ type: "paragraph", children: [{ type: "text", text: "" }] }],
            }
          }
        }
        break
      }
      case "entry_ref": {
        const c = getEntryRefConstraints(field)
        if (field.required && c.multiple) {
          out[field.key] = []
        }
        break
      }
      default:
        break
    }
  }
  return out
}

export function createNewPart(partKind: PartKindDescription, usedIds: Set<string>): CompositionPart {
  return {
    id: generateFreshPartId(usedIds),
    kind: partKind.kind,
    value: createInitialRecordForFields(partKind.fields, usedIds),
  }
}

function regenerateNestedPartIds(
  fields: PermittedField[],
  obj: Record<string, unknown>,
  usedIds: Set<string>,
): Record<string, unknown> {
  const next = deepClone(obj)
  for (const field of fields) {
    const val = next[field.key]
    if (val === undefined) continue
    if (field.kind === "record" && isPlainObject(val)) {
      next[field.key] = regenerateNestedPartIds(getSubRecordFields(field), val, usedIds)
    } else if (field.kind === "composition" && Array.isArray(val)) {
      const constraints = getCompositionConstraints(field)
      const partKindMap = new Map((constraints.parts ?? []).map(p => [p.kind, p]))
      next[field.key] = val.map(item => {
        if (!isPlainObject(item)) return item
        const kind = typeof item.kind === "string" ? item.kind : ""
        const pk = partKindMap.get(kind)
        const pv = isPlainObject(item.value) ? item.value : {}
        const newId = generateFreshPartId(usedIds)
        return {
          ...item,
          id: newId,
          value: pk ? regenerateNestedPartIds(pk.fields, pv, usedIds) : deepClone(pv),
        }
      })
    }
  }
  return next
}

export function clonePartWithFreshIds(
  partKind: PartKindDescription | undefined,
  part: CompositionPart,
  usedIds: Set<string>,
): CompositionPart {
  const freshId = generateFreshPartId(usedIds)
  const clonedValue = partKind
    ? regenerateNestedPartIds(partKind.fields, part.value, usedIds)
    : deepClone(part.value)
  return {
    id: freshId,
    kind: part.kind,
    value: clonedValue,
  }
}

export function pathsEqual(a: PathSegment[], b: PathSegment[]): boolean {
  if (a.length !== b.length) return false
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return false
  }
  return true
}

export function isPathPrefix(prefix: PathSegment[], candidate: PathSegment[]): boolean {
  if (prefix.length > candidate.length) return false
  for (let i = 0; i < prefix.length; i++) {
    if (prefix[i] !== candidate[i]) return false
  }
  return true
}

export function getValueAtPath(
  root: Record<string, unknown>,
  path: PathSegment[],
): { present: boolean, value: unknown } {
  let cursor: unknown = root
  for (const seg of path) {
    if (typeof seg === "number") {
      if (!Array.isArray(cursor) || seg < 0 || seg >= cursor.length) {
        return { present: false, value: undefined }
      }
      cursor = cursor[seg]
    } else {
      if (!isPlainObject(cursor) || !Object.prototype.hasOwnProperty.call(cursor, seg)) {
        return { present: false, value: undefined }
      }
      cursor = cursor[seg]
    }
  }
  return { present: true, value: cursor }
}

export function updateValueAtPath(
  root: Record<string, unknown>,
  path: PathSegment[],
  update: { present: true, value: unknown } | { present: false },
): Record<string, unknown> {
  if (path.length === 0) return root

  function step(current: unknown, idx: number): unknown {
    const seg = path[idx]!
    const isLast = idx === path.length - 1

    if (typeof seg === "number") {
      const arr = Array.isArray(current) ? [...current] : []
      if (isLast) {
        if (update.present) {
          arr[seg] = update.value
        } else {
          arr.splice(seg, 1)
        }
        return arr
      }
      arr[seg] = step(arr[seg], idx + 1)
      return arr
    }

    const obj = isPlainObject(current) ? { ...current } : {}
    if (isLast) {
      if (update.present) {
        obj[seg] = update.value
      } else {
        delete obj[seg]
      }
      return obj
    }
    obj[seg] = step(obj[seg], idx + 1)
    return obj
  }

  return step(root, 0) as Record<string, unknown>
}

export function countPartsByKind(parts: CompositionPart[]): Map<string, number> {
  const map = new Map<string, number>()
  for (const p of parts) {
    map.set(p.kind, (map.get(p.kind) ?? 0) + 1)
  }
  return map
}

export function summarizePart(part: CompositionPart, partKind: PartKindDescription | undefined): string {
  for (const field of partKind?.fields ?? []) {
    const v = part.value[field.key]
    if (field.kind === "text" && typeof v === "string" && v.trim().length > 0) {
      const trimmed = v.trim()
      return trimmed.length > 60 ? `${trimmed.slice(0, 57)}…` : trimmed
    }
    if (field.kind === "rich_text" && isPlainObject(v) && Array.isArray(v.blocks)) {
      const snippet = extractRichTextSnippet(v.blocks)
      if (snippet) return snippet.length > 60 ? `${snippet.slice(0, 57)}…` : snippet
    }
    if (field.kind === "entry_ref") {
      if (typeof v === "string" && v.length > 0) return `Entry ${v}`
      if (Array.isArray(v) && v.length > 0) return `${v.length} referenced ${v.length === 1 ? "entry" : "entries"}`
    }
  }
  // Summarize nested compositions if no text/ref summary was found.
  const nestedCounts: string[] = []
  for (const field of partKind?.fields ?? []) {
    if (field.kind === "composition") {
      const arr = Array.isArray(part.value[field.key]) ? (part.value[field.key] as unknown[]) : []
      nestedCounts.push(`${field.label}: ${arr.length}`)
    }
  }
  if (nestedCounts.length > 0) return nestedCounts.join(" · ")
  return partKind?.label ?? part.kind
}

function extractRichTextSnippet(blocks: unknown[]): string {
  for (const b of blocks) {
    if (!isPlainObject(b) || !Array.isArray(b.children)) continue
    let line = ""
    for (const child of b.children) {
      if (!isPlainObject(child)) continue
      if (child.type === "text" && typeof child.text === "string") {
        line += child.text
      } else if ((child.type === "link" || child.type === "entry_link") && Array.isArray(child.children)) {
        for (const t of child.children) {
          if (isPlainObject(t) && typeof t.text === "string") line += t.text
        }
      }
    }
    if (line.trim()) return line.trim()
  }
  return ""
}

/**
 * Find all other composition containers across the Entry that accept `part.kind`
 * (excluding the current container and any descendant container inside `part` itself).
 */
export function findCompatibleMoveTargets(
  schemaFields: PermittedField[],
  values: Record<string, unknown>,
  sourceContainerPointer: string,
  sourcePartPointer: string,
  part: CompositionPart,
  partKind: PartKindDescription | undefined,
): MoveTargetOption[] {
  const results: MoveTargetOption[] = []
  const extraDepth = partKind ? measureRecordExtraDepth(partKind.fields, part.value) : 0

  function walk(
    fields: PermittedField[],
    obj: Record<string, unknown>,
    basePointer: string,
    basePath: PathSegment[],
    labelPrefix: string[],
    depth: number,
  ) {
    for (const field of fields) {
      const fieldPointer = joinPtr(basePointer, field.key)
      const fieldPath = [...basePath, field.key]
      const val = obj[field.key]

      if (field.kind === "record") {
        if (isPlainObject(val)) {
          walk(getSubRecordFields(field), val, fieldPointer, fieldPath, [...labelPrefix, field.label], depth + 1)
        }
        continue
      }

      if (field.kind === "composition") {
        const constraints = getCompositionConstraints(field)
        const parts = asCompositionParts(val)
        const isCurrent = fieldPointer === sourceContainerPointer
        const isDescendant = fieldPointer.startsWith(`${sourcePartPointer}/`)
        const allowedPartKind = (constraints.parts ?? []).find(p => p.kind === part.kind)

        if (field.editable && !isCurrent && !isDescendant && allowedPartKind) {
          const kindCount = parts.filter(p => p.kind === part.kind).length
          let disabled = false
          let reason: string | undefined
          if (depth + 1 + extraDepth > MAX_NESTING_DEPTH) {
            disabled = true
            reason = `Exceeds max depth (${MAX_NESTING_DEPTH})`
          } else if (constraints.max_items !== undefined && parts.length >= constraints.max_items) {
            disabled = true
            reason = `Full (${parts.length}/${constraints.max_items})`
          } else if (allowedPartKind.max_count !== undefined && kindCount >= allowedPartKind.max_count) {
            disabled = true
            reason = `Max ${allowedPartKind.max_count} ${allowedPartKind.label}`
          }

          results.push({
            containerPointer: fieldPointer,
            containerPath: fieldPath,
            label: [...labelPrefix, field.label].join(" → "),
            depth,
            itemCount: parts.length,
            maxItems: constraints.max_items,
            disabled,
            reason,
          })
        }

        // Recurse into existing parts of this composition to discover nested group containers.
        const partKindMap = new Map((constraints.parts ?? []).map(p => [p.kind, p]))
        for (let i = 0; i < parts.length; i++) {
          const childPart = parts[i]!
          const childPartPointer = joinPtr(fieldPointer, i)
          if (childPartPointer === sourcePartPointer || childPartPointer.startsWith(`${sourcePartPointer}/`)) {
            continue
          }
          const childKind = partKindMap.get(childPart.kind)
          if (!childKind) continue
          const partLabel = `${childKind.label} #${i + 1}`
          walk(
            childKind.fields,
            childPart.value,
            joinPtr(childPartPointer, "value"),
            [...fieldPath, i, "value"],
            [...labelPrefix, field.label, partLabel],
            depth + 1,
          )
        }
      }
    }
  }

  walk(schemaFields, values, "/content", [], [], 0)
  return results
}

/**
 * Atomically insert a new Part into `containerPath` at `index` (0..=len).
 */
export function insertPartInValues(
  values: Record<string, unknown>,
  containerPath: PathSegment[],
  index: number,
  part: CompositionPart,
): Record<string, unknown> {
  const existing = asCompositionParts(getValueAtPath(values, containerPath).value)
  const clamped = Math.max(0, Math.min(index, existing.length))
  const nextArr = [...existing]
  nextArr.splice(clamped, 0, part)
  return updateValueAtPath(values, containerPath, { present: true, value: nextArr })
}

/**
 * Atomically delete the Part at `index` from `containerPath`.
 */
export function deletePartInValues(
  values: Record<string, unknown>,
  containerPath: PathSegment[],
  index: number,
): Record<string, unknown> {
  const existing = asCompositionParts(getValueAtPath(values, containerPath).value)
  if (index < 0 || index >= existing.length) return values
  const nextArr = [...existing]
  nextArr.splice(index, 1)
  return updateValueAtPath(values, containerPath, { present: true, value: nextArr })
}

/**
 * Atomically move a Part from `(sourcePath, sourceIndex)` to `(destPath, destSlotIndex)`
 * preserving the Part's exact ID and all nested IDs.
 *
 * `destSlotIndex` uses 0..=len pre-mutation insertion slot semantics (matching Blood's `CompositionOp.Move`).
 */
export function movePartInValues(
  values: Record<string, unknown>,
  sourcePath: PathSegment[],
  sourceIndex: number,
  destPath: PathSegment[],
  destSlotIndex: number,
): Record<string, unknown> {
  const sourceArr = asCompositionParts(getValueAtPath(values, sourcePath).value)
  if (sourceIndex < 0 || sourceIndex >= sourceArr.length) return values
  const movingPart = sourceArr[sourceIndex]!

  // Same-container move
  if (pathsEqual(sourcePath, destPath)) {
    const clampedSlot = Math.max(0, Math.min(destSlotIndex, sourceArr.length))
    const adjustedIndex = clampedSlot > sourceIndex ? clampedSlot - 1 : clampedSlot
    if (adjustedIndex === sourceIndex) return values
    const nextArr = [...sourceArr]
    nextArr.splice(sourceIndex, 1)
    nextArr.splice(adjustedIndex, 0, movingPart)
    return updateValueAtPath(values, sourcePath, { present: true, value: nextArr })
  }

  // Prevent cyclic move into self or descendant
  const sourcePartPath = [...sourcePath, sourceIndex]
  if (isPathPrefix(sourcePartPath, destPath)) {
    return values
  }

  // Remove from source container first
  const nextSourceArr = [...sourceArr]
  nextSourceArr.splice(sourceIndex, 1)
  const afterRemove = updateValueAtPath(values, sourcePath, { present: true, value: nextSourceArr })

  // If destination lies inside a sibling that appeared AFTER sourceIndex in sourcePath,
  // adjust that sibling index by -1 after removal.
  const adjustedDestPath = [...destPath]
  if (isPathPrefix(sourcePath, destPath) && destPath.length > sourcePath.length) {
    const siblingIdx = destPath[sourcePath.length]
    if (typeof siblingIdx === "number" && siblingIdx > sourceIndex) {
      adjustedDestPath[sourcePath.length] = siblingIdx - 1
    }
  }

  const destArr = asCompositionParts(getValueAtPath(afterRemove, adjustedDestPath).value)
  const clampedDest = Math.max(0, Math.min(destSlotIndex, destArr.length))
  const nextDestArr = [...destArr]
  nextDestArr.splice(clampedDest, 0, movingPart)
  return updateValueAtPath(afterRemove, adjustedDestPath, { present: true, value: nextDestArr })
}

/**
 * Find ancestor part IDs along a JSON pointer so validation errors inside collapsed Parts can auto-expand them.
 */
export function findPartIdsAlongPointer(
  schemaFields: PermittedField[],
  values: Record<string, unknown>,
  targetPointer: string,
): string[] {
  const partIds: string[] = []

  function walk(fields: PermittedField[], obj: Record<string, unknown>, basePointer: string) {
    for (const field of fields) {
      const fieldPointer = joinPtr(basePointer, field.key)
      if (targetPointer !== fieldPointer && !targetPointer.startsWith(`${fieldPointer}/`)) {
        continue
      }
      const val = obj[field.key]
      if (field.kind === "record" && isPlainObject(val)) {
        walk(getSubRecordFields(field), val, fieldPointer)
      } else if (field.kind === "composition" && Array.isArray(val)) {
        const constraints = getCompositionConstraints(field)
        const partKindMap = new Map((constraints.parts ?? []).map(p => [p.kind, p]))
        for (let i = 0; i < val.length; i++) {
          const partPointer = joinPtr(fieldPointer, i)
          if (targetPointer === partPointer || targetPointer.startsWith(`${partPointer}/`)) {
            const item = val[i]
            if (isPlainObject(item)) {
              if (typeof item.id === "string" && item.id) partIds.push(item.id)
              const pk = typeof item.kind === "string" ? partKindMap.get(item.kind) : undefined
              if (pk && isPlainObject(item.value)) {
                walk(pk.fields, item.value, joinPtr(partPointer, "value"))
              }
            }
            break
          }
        }
      }
    }
  }

  walk(schemaFields, values, "/content")
  return partIds
}
