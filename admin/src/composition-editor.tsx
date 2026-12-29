import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react"
import {
  ArrowDown,
  ArrowUp,
  ChevronDown,
  ChevronRight,
  Copy,
  CornerDownRight,
  GripVertical,
  Lock,
  Plus,
  Trash2,
} from "lucide-react"
import {
  MAX_NESTING_DEPTH,
  MAX_PARTS_PER_REVISION,
  asCompositionParts,
  clonePartWithFreshIds,
  collectAllPartIds,
  countAllParts,
  countPartSubtree,
  countPartsByKind,
  createNewPart,
  deletePartInValues,
  findCompatibleMoveTargets,
  getCompositionConstraints,
  insertPartInValues,
  measureRecordExtraDepth,
  movePartInValues,
  pathsEqual,
  summarizePart,
  type CompositionPart,
  type FocusTarget,
  type PartControlFocus,
  type PathSegment,
} from "./composer-state"
import type { EntriesClient, EntrySummary } from "./entries-api"
import { SchemaFieldsRenderer, type FieldErrorMap } from "./entry-form-fields"
import {
  describeFieldConstraints,
  pointerToDomId,
  type DraftContentState,
} from "./form-state"
import type {
  CompositionConstraints,
  PartKindDescription,
  PermittedField,
} from "./schemas-api"

export interface RegisteredCompositionContainer {
  containerPointer: string
  containerPath: PathSegment[]
  depth: number
  constraints: CompositionConstraints
  parts: CompositionPart[]
  readOnly: boolean
}

export interface ActivePartDrag {
  partId: string
  partKind: string
  partLabel: string
  sourceContainerPointer: string
  sourceContainerPath: PathSegment[]
  sourceIndex: number
  sourcePartPointer: string
  extraDepth: number
  active: boolean
  dropTarget: {
    containerPointer: string
    containerPath: PathSegment[]
    slotIndex: number
  } | null
}

export interface ComposerContextValue {
  rootFields: PermittedField[]
  draft: DraftContentState
  entries: EntriesClient
  entryCache: Map<string, EntrySummary | null>
  reusableTypeKeys: ReadonlySet<string>
  collapsedParts: ReadonlySet<string>
  onToggleCollapse: (partId: string) => void
  onStructuralValuesChange: (
    nextValues: Record<string, unknown>,
    focusAfter: FocusTarget,
    focusOnUndo: FocusTarget,
    clearErrorPrefix?: string,
  ) => void
  activeDrag: ActivePartDrag | null
  registerContainer: (info: RegisteredCompositionContainer) => () => void
  startPartDrag: (
    event: React.PointerEvent,
    params: {
      partId: string
      partKind: string
      partLabel: string
      sourceContainerPointer: string
      sourceContainerPath: PathSegment[]
      sourceIndex: number
      sourcePartPointer: string
      extraDepth: number
    },
  ) => void
}

const ComposerContext = createContext<ComposerContextValue | null>(null)

export function useComposerContext(): ComposerContextValue {
  const ctx = useContext(ComposerContext)
  if (!ctx) {
    throw new Error("ComposerContext must be provided above SchemaFieldsRenderer")
  }
  return ctx
}

export function ComposerProvider({
  rootFields,
  draft,
  entries,
  entryCache,
  reusableTypeKeys,
  collapsedParts,
  onToggleCollapse,
  onStructuralValuesChange,
  children,
}: {
  rootFields: PermittedField[]
  draft: DraftContentState
  entries: EntriesClient
  entryCache: Map<string, EntrySummary | null>
  reusableTypeKeys: ReadonlySet<string>
  collapsedParts: ReadonlySet<string>
  onToggleCollapse: (partId: string) => void
  onStructuralValuesChange: (
    nextValues: Record<string, unknown>,
    focusAfter: FocusTarget,
    focusOnUndo: FocusTarget,
    clearErrorPrefix?: string,
  ) => void
  children: React.ReactNode
}) {
  const containersRef = useRef<Map<string, RegisteredCompositionContainer>>(new Map())
  const draftValuesRef = useRef(draft.values)
  draftValuesRef.current = draft.values

  const onStructuralRef = useRef(onStructuralValuesChange)
  onStructuralRef.current = onStructuralValuesChange

  const [activeDrag, setActiveDrag] = useState<ActivePartDrag | null>(null)
  const activeDragRef = useRef<ActivePartDrag | null>(null)

  const registerContainer = useCallback((info: RegisteredCompositionContainer) => {
    containersRef.current.set(info.containerPointer, info)
    return () => {
      if (containersRef.current.get(info.containerPointer) === info) {
        containersRef.current.delete(info.containerPointer)
      }
    }
  }, [])

  const canDropIntoContainer = useCallback((
    drag: ActivePartDrag,
    container: RegisteredCompositionContainer,
  ): boolean => {
    if (container.readOnly) return false
    if (container.containerPointer.startsWith(`${drag.sourcePartPointer}/`)) return false
    const partDef = (container.constraints.parts ?? []).find(p => p.kind === drag.partKind)
    if (!partDef) return false

    const sameContainer = container.containerPointer === drag.sourceContainerPointer
    if (!sameContainer) {
      if (container.depth + 1 + drag.extraDepth > MAX_NESTING_DEPTH) return false
      if (container.constraints.max_items !== undefined && container.parts.length >= container.constraints.max_items) {
        return false
      }
      if (partDef.max_count !== undefined) {
        const count = container.parts.filter(p => p.kind === drag.partKind).length
        if (count >= partDef.max_count) return false
      }
    }
    return true
  }, [])

  const computeDropTarget = useCallback((
    drag: ActivePartDrag,
    clientX: number,
    clientY: number,
  ): ActivePartDrag["dropTarget"] => {
    const resolvePartDrop = (partEl: HTMLElement): ActivePartDrag["dropTarget"] => {
      const targetPartId = partEl.dataset.partId ?? ""
      const targetContainerPtr = partEl.dataset.containerPointer ?? ""
      const targetIdx = Number(partEl.dataset.partIndex ?? "-1")
      if (targetPartId === drag.partId) return null
      if (targetContainerPtr.startsWith(`${drag.sourcePartPointer}/`)) return null

      const container = containersRef.current.get(targetContainerPtr)
      if (!container || targetIdx < 0 || !canDropIntoContainer(drag, container)) return null

      const rect = partEl.getBoundingClientRect()
      const midY = rect.top + rect.height / 2
      let slotIndex = clientY < midY ? targetIdx : targetIdx + 1

      // For adjacent siblings in the same container, dragging onto the neighbor
      // should swap rather than resolving to a no-op slot next to the dragged item.
      if (container.containerPointer === drag.sourceContainerPointer) {
        if (targetIdx === drag.sourceIndex + 1 && slotIndex === targetIdx) {
          slotIndex = targetIdx + 1
        } else if (targetIdx === drag.sourceIndex - 1 && slotIndex === targetIdx + 1) {
          slotIndex = targetIdx
        }
      }

      return {
        containerPointer: container.containerPointer,
        containerPath: container.containerPath,
        slotIndex,
      }
    }

    const els = document.elementsFromPoint(clientX, clientY)
    for (const el of els) {
      const partEl = (el as HTMLElement).closest?.("[data-composer-part]") as HTMLElement | null
      if (partEl) {
        const drop = resolvePartDrop(partEl)
        if (drop) return drop
        continue
      }

      const containerEl = (el as HTMLElement).closest?.("[data-composer-container]") as HTMLElement | null
      if (containerEl) {
        const ptr = containerEl.dataset.composerContainer ?? ""
        const container = containersRef.current.get(ptr)
        if (!container || !canDropIntoContainer(drag, container)) continue

        const directParts = Array.from(
          containerEl.querySelectorAll<HTMLElement>(`[data-composer-part][data-container-pointer="${CSS.escape(ptr)}"]`),
        )
        let slotIndex = container.parts.length
        for (let i = 0; i < directParts.length; i++) {
          const rect = directParts[i]!.getBoundingClientRect()
          if (clientY < rect.top + rect.height / 2) {
            slotIndex = i
            break
          }
        }
        return {
          containerPointer: container.containerPointer,
          containerPath: container.containerPath,
          slotIndex,
        }
      }
    }

    // Fallback: hit-test mounted part rects directly (handles gaps and edge coords cleanly).
    const allParts = Array.from(document.querySelectorAll<HTMLElement>("[data-composer-part]"))
    for (let i = allParts.length - 1; i >= 0; i--) {
      const partEl = allParts[i]!
      const rect = partEl.getBoundingClientRect()
      if (clientX >= rect.left && clientX <= rect.right && clientY >= rect.top && clientY <= rect.bottom) {
        const drop = resolvePartDrop(partEl)
        if (drop) return drop
      }
    }

    return null
  }, [canDropIntoContainer])

  const startPartDrag = useCallback((
    event: React.PointerEvent,
    params: {
      partId: string
      partKind: string
      partLabel: string
      sourceContainerPointer: string
      sourceContainerPath: PathSegment[]
      sourceIndex: number
      sourcePartPointer: string
      extraDepth: number
    },
  ) => {
    if (event.button !== 0) return
    event.preventDefault()

    const startX = event.clientX
    const startY = event.clientY
    const initial: ActivePartDrag = {
      ...params,
      active: false,
      dropTarget: null,
    }
    activeDragRef.current = initial

    function cleanup() {
      window.removeEventListener("pointermove", handleMove)
      window.removeEventListener("pointerup", handleUp)
      window.removeEventListener("pointercancel", handleCancel)
      window.removeEventListener("keydown", handleKeyDown)
      activeDragRef.current = null
      setActiveDrag(null)
    }

    function handleMove(e: PointerEvent) {
      const cur = activeDragRef.current
      if (!cur) return
      const movedEnough = cur.active || Math.hypot(e.clientX - startX, e.clientY - startY) >= 4
      if (!movedEnough) return
      const dropTarget = computeDropTarget(cur, e.clientX, e.clientY)
      const next: ActivePartDrag = { ...cur, active: true, dropTarget }
      activeDragRef.current = next
      setActiveDrag(next)
    }

    function handleUp() {
      const cur = activeDragRef.current
      cleanup()
      if (!cur || !cur.active || !cur.dropTarget) return

      const { sourceContainerPath, sourceIndex, dropTarget, partId, sourceContainerPointer } = cur
      const same = pathsEqual(sourceContainerPath, dropTarget.containerPath)
      if (same) {
        const adjusted = dropTarget.slotIndex > sourceIndex ? dropTarget.slotIndex - 1 : dropTarget.slotIndex
        if (adjusted === sourceIndex) return
      }

      const nextValues = movePartInValues(
        draftValuesRef.current,
        sourceContainerPath,
        sourceIndex,
        dropTarget.containerPath,
        dropTarget.slotIndex,
      )
      onStructuralRef.current(
        nextValues,
        { kind: "part", partId, control: "drag" },
        { kind: "part", partId, control: "drag" },
        sourceContainerPointer,
      )
    }

    function handleCancel() {
      cleanup()
    }

    function handleKeyDown(e: KeyboardEvent) {
      if (e.key === "Escape") {
        e.preventDefault()
        cleanup()
      }
    }

    window.addEventListener("pointermove", handleMove)
    window.addEventListener("pointerup", handleUp)
    window.addEventListener("pointercancel", handleCancel)
    window.addEventListener("keydown", handleKeyDown)
  }, [computeDropTarget])

  const value = useMemo<ComposerContextValue>(() => ({
    rootFields,
    draft,
    entries,
    entryCache,
    reusableTypeKeys,
    collapsedParts,
    onToggleCollapse,
    onStructuralValuesChange,
    activeDrag,
    registerContainer,
    startPartDrag,
  }), [
    rootFields,
    draft,
    entries,
    entryCache,
    reusableTypeKeys,
    collapsedParts,
    onToggleCollapse,
    onStructuralValuesChange,
    activeDrag,
    registerContainer,
    startPartDrag,
  ])

  return <ComposerContext.Provider value={value}>
    {children}
  </ComposerContext.Provider>
}

interface PartPickerBarProps {
  label: string
  allowedParts: PartKindDescription[]
  parts: CompositionPart[]
  countsByKind: Map<string, number>
  maxItems?: number
  depth: number
  totalRevisionParts: number
  readOnly: boolean
  containerPointer: string
  isPrimaryAddBar?: boolean
  onPick: (partKind: PartKindDescription) => void
  onCancel?: () => void
}

function PartPickerBar({
  label,
  allowedParts,
  parts,
  countsByKind,
  maxItems,
  depth,
  totalRevisionParts,
  readOnly,
  containerPointer,
  isPrimaryAddBar,
  onPick,
  onCancel,
}: PartPickerBarProps) {
  const atMaxTotal = maxItems !== undefined && parts.length >= maxItems
  const atMaxDepth = depth + 1 > MAX_NESTING_DEPTH
  const atMaxRevisionParts = totalRevisionParts + 1 > MAX_PARTS_PER_REVISION

  return <div
    className={`composer-picker-bar${isPrimaryAddBar ? " composer-picker-primary" : " composer-picker-inline"}`}
    role="group"
    aria-label={label}
  >
    <span className="composer-picker-label">{label}</span>
    <div className="composer-picker-buttons">
      {allowedParts.map((pk, idx) => {
        const count = countsByKind.get(pk.kind) ?? 0
        const atMaxKind = pk.max_count !== undefined && count >= pk.max_count
        const disabled = readOnly || atMaxTotal || atMaxKind || atMaxDepth || atMaxRevisionParts
        let reason = pk.help || `Add ${pk.label}`
        if (atMaxDepth) reason = `Maximum nesting depth (${MAX_NESTING_DEPTH}) reached`
        else if (atMaxRevisionParts) reason = `Maximum total parts per revision (${MAX_PARTS_PER_REVISION}) reached`
        else if (atMaxTotal) reason = `Maximum of ${maxItems} items reached`
        else if (atMaxKind) reason = `Maximum of ${pk.max_count} ${pk.label} parts reached`

        return <button
          key={pk.kind}
          type="button"
          className="composer-add-part-btn"
          data-composer-add={isPrimaryAddBar && idx === 0 ? containerPointer : undefined}
          data-part-kind-pick={pk.kind}
          disabled={disabled}
          title={reason}
          onClick={() => onPick(pk)}
        >
          <Plus aria-hidden="true" />
          <span>{pk.label}</span>
          {pk.max_count !== undefined && (
            <span className="composer-count-pill">{count}/{pk.max_count}</span>
          )}
        </button>
      })}
      {onCancel && (
        <button type="button" className="entries-small-btn" onClick={onCancel}>
          Cancel
        </button>
      )}
    </div>
    {atMaxDepth && (
      <p className="composer-limit-note">
        Maximum nesting depth ({MAX_NESTING_DEPTH}) reached. Deeper nested parts cannot be added here.
      </p>
    )}
    {!atMaxDepth && atMaxTotal && (
      <p className="composer-limit-note">
        Maximum total count ({maxItems}) reached. Remove a part before adding another.
      </p>
    )}
    {!atMaxDepth && !atMaxTotal && atMaxRevisionParts && (
      <p className="composer-limit-note">
        Maximum total parts per revision ({MAX_PARTS_PER_REVISION}) reached.
      </p>
    )}
  </div>
}

export interface CompositionFieldEditorProps {
  field: PermittedField
  pointer: string
  keyPath: PathSegment[]
  depth: number
  value: unknown
  readOnly: boolean
  errors: FieldErrorMap
  onChangeValue: (
    keyPath: PathSegment[],
    pointer: string,
    update: { present: true, value: unknown } | { present: false },
    options?: { structural?: boolean },
  ) => void
  onChangeInteger: (keyPath: PathSegment[], pointer: string, rawKey: string, raw: string) => void
}

export function CompositionFieldEditor({
  field,
  pointer,
  keyPath,
  depth,
  value,
  readOnly,
  errors,
  onChangeValue,
  onChangeInteger,
}: CompositionFieldEditorProps) {
  const composer = useComposerContext()
  const constraints = getCompositionConstraints(field)
  const allowedParts = constraints.parts ?? []
  const partKindMap = useMemo(
    () => new Map(allowedParts.map(p => [p.kind, p])),
    [allowedParts],
  )
  const parts = useMemo(() => asCompositionParts(value), [value])
  const countsByKind = useMemo(() => countPartsByKind(parts), [parts])
  const totalRevisionParts = useMemo(
    () => countAllParts(composer.rootFields, composer.draft.values),
    [composer.rootFields, composer.draft.values],
  )

  const [insertBeforeIndex, setInsertBeforeIndex] = useState<number | null>(null)
  const [moveMenuPartId, setMoveMenuPartId] = useState<string | null>(null)

  const domId = pointerToDomId(pointer)
  const helpId = field.help ? `${domId}--help` : null
  const constraintText = describeFieldConstraints(field)
  const constraintId = constraintText ? `${domId}--constraints` : null
  const errorMessage = errors[pointer]
  const errorId = errorMessage ? `${domId}--error` : null
  const describedBy = [errorId, helpId, constraintId].filter((id): id is string => Boolean(id)).join(" ") || undefined

  const minItems = constraints.min_items ?? 0
  const maxItems = constraints.max_items
  const belowMinTotal = parts.length < minItems
  const atMaxTotal = maxItems !== undefined && parts.length >= maxItems
  const atMaxDepth = depth + 1 > MAX_NESTING_DEPTH

  const unmetKindMinimums = useMemo(
    () => allowedParts.filter(pk => pk.min_count !== undefined && (countsByKind.get(pk.kind) ?? 0) < pk.min_count),
    [allowedParts, countsByKind],
  )

  // Register this container for pointer drag-and-drop hit testing.
  const { registerContainer } = composer
  useEffect(() => {
    return registerContainer({
      containerPointer: pointer,
      containerPath: keyPath,
      depth,
      constraints,
      parts,
      readOnly,
    })
  }, [registerContainer, pointer, keyPath, depth, constraints, parts, readOnly])

  function handleInsertAt(index: number, pk: PartKindDescription) {
    if (readOnly) return
    const usedIds = collectAllPartIds(composer.rootFields, composer.draft.values)
    const newPart = createNewPart(pk, usedIds)
    const nextValues = insertPartInValues(composer.draft.values, keyPath, index, newPart)
    setInsertBeforeIndex(null)
    setMoveMenuPartId(null)
    composer.onStructuralValuesChange(
      nextValues,
      { kind: "part", partId: newPart.id, control: "header" },
      { kind: "container-add", containerPointer: pointer },
      pointer,
    )
  }

  function handleMoveWithin(index: number, direction: -1 | 1, control: PartControlFocus) {
    if (readOnly) return
    const targetIdx = index + direction
    if (targetIdx < 0 || targetIdx >= parts.length) return
    const part = parts[index]!
    const slotIndex = direction === 1 ? index + 2 : index - 1
    const nextValues = movePartInValues(composer.draft.values, keyPath, index, keyPath, slotIndex)
    setMoveMenuPartId(null)
    composer.onStructuralValuesChange(
      nextValues,
      { kind: "part", partId: part.id, control },
      { kind: "part", partId: part.id, control },
      pointer,
    )
  }

  function handleMoveToContainer(index: number, destPath: PathSegment[], destSlotIndex: number) {
    if (readOnly) return
    const part = parts[index]!
    const nextValues = movePartInValues(composer.draft.values, keyPath, index, destPath, destSlotIndex)
    setMoveMenuPartId(null)
    composer.onStructuralValuesChange(
      nextValues,
      { kind: "part", partId: part.id, control: "header" },
      { kind: "part", partId: part.id, control: "move-to" },
      pointer,
    )
  }

  function handleDuplicate(index: number) {
    if (readOnly) return
    const part = parts[index]!
    const pk = partKindMap.get(part.kind)
    const usedIds = collectAllPartIds(composer.rootFields, composer.draft.values)
    const clone = clonePartWithFreshIds(pk, part, usedIds)
    const nextValues = insertPartInValues(composer.draft.values, keyPath, index + 1, clone)
    setMoveMenuPartId(null)
    composer.onStructuralValuesChange(
      nextValues,
      { kind: "part", partId: clone.id, control: "header" },
      { kind: "part", partId: part.id, control: "duplicate" },
      pointer,
    )
  }

  function handleDelete(index: number) {
    if (readOnly) return
    const removed = parts[index]!
    const nextValues = deletePartInValues(composer.draft.values, keyPath, index)
    setInsertBeforeIndex(null)
    setMoveMenuPartId(null)

    const remainingAfter = parts.filter((_, i) => i !== index)
    const nextFocus: FocusTarget = remainingAfter.length > 0
      ? {
          kind: "part",
          partId: remainingAfter[Math.min(index, remainingAfter.length - 1)]!.id,
          control: "header",
        }
      : { kind: "container-add", containerPointer: pointer }

    composer.onStructuralValuesChange(
      nextValues,
      nextFocus,
      { kind: "part", partId: removed.id, control: "delete" },
      pointer,
    )
  }

  const dropHere = composer.activeDrag?.active && composer.activeDrag.dropTarget?.containerPointer === pointer
    ? composer.activeDrag.dropTarget.slotIndex
    : null

  const hasSubError = Object.keys(errors).some(k => k === pointer || k.startsWith(`${pointer}/`))

  return <div
    id={domId}
    tabIndex={-1}
    data-composer-container={pointer}
    data-composer-depth={depth}
    className={`composer-container${depth > 0 ? " composer-container-nested" : ""}${!field.editable ? " form-field-readonly" : ""}${hasSubError ? " form-field-invalid" : ""}${dropHere !== null && parts.length === 0 ? " composer-drop-empty-active" : ""}`}
    aria-invalid={hasSubError ? "true" : undefined}
    aria-describedby={describedBy}
  >
    <div className="composer-container-header">
      <div className="composer-container-title-group">
        <span className="form-field-title">{field.label}</span>
        <span className="form-field-badges">
          <span className={`form-badge ${belowMinTotal ? "form-badge-required" : "form-badge-value"}`}>
            {maxItems !== undefined ? `${parts.length} / ${maxItems} parts` : `${parts.length} ${parts.length === 1 ? "part" : "parts"}`}
          </span>
          {minItems > 0 && (
            <span className={`form-badge ${belowMinTotal ? "form-badge-required" : "form-badge-preserved"}`}>
              Min {minItems}
            </span>
          )}
          {depth > 0 && (
            <span className={`form-badge ${atMaxDepth ? "form-badge-required" : "form-badge-kind"}`}>
              Level {depth + 1}/{MAX_NESTING_DEPTH}
            </span>
          )}
          {field.required && <span className="form-badge form-badge-required">Required</span>}
          {!field.editable && <span className="form-badge form-badge-readonly"><Lock aria-hidden="true" /> Read-only</span>}
        </span>
      </div>
      {field.help && <p id={helpId!} className="form-field-help">{field.help}</p>}
      {constraintText && <p id={constraintId!} className="form-field-constraints">{constraintText}</p>}
      {unmetKindMinimums.length > 0 && (
        <p className="composer-min-warning" role="status">
          Minimum required:{" "}
          {unmetKindMinimums
            .map(pk => `${pk.label} (${countsByKind.get(pk.kind) ?? 0}/${pk.min_count})`)
            .join(", ")}
        </p>
      )}
      {errorMessage && <p id={errorId!} className="form-field-error" role="alert">{errorMessage}</p>}
    </div>

    <div className="composer-parts-list" role="list" aria-label={field.label}>
      {parts.length === 0 ? (
        <div className="composer-empty-slot">
          <p className="form-muted">
            {dropHere === 0 ? "Drop part here" : `No parts in ${field.label} yet.`}
          </p>
        </div>
      ) : (
        parts.map((part, index) => {
          const partPtr = `${pointer}/${index}`
          const partDomId = pointerToDomId(partPtr)
          const pk = partKindMap.get(part.kind)
          const kindLabel = pk?.label ?? part.kind
          const isCollapsed = composer.collapsedParts.has(part.id)
          const isDragging = composer.activeDrag?.active && composer.activeDrag.partId === part.id
          const partError = errors[partPtr]
          const hasDescendantError = Object.keys(errors).some(k => k === partPtr || k.startsWith(`${partPtr}/`))

          const kindCount = countsByKind.get(part.kind) ?? 0
          const subtreeSize = pk ? countPartSubtree(pk, part.value) : 1
          const extraDepth = pk ? measureRecordExtraDepth(pk.fields, part.value) : 0
          const canDuplicate = !readOnly &&
            !atMaxTotal &&
            !atMaxDepth &&
            (pk?.max_count === undefined || kindCount + 1 <= pk.max_count) &&
            (totalRevisionParts + subtreeSize <= MAX_PARTS_PER_REVISION)

          const moveTargets = !readOnly
            ? findCompatibleMoveTargets(composer.rootFields, composer.draft.values, pointer, partPtr, part, pk)
            : []

          const isTwoColumnPart = Boolean(
            pk &&
            pk.fields.length === 2 &&
            pk.fields.every(f => f.kind === "composition"),
          )

          const showDropBefore = dropHere === index
          const showDropAfter = index === parts.length - 1 && dropHere === parts.length

          return <div key={part.id || `${partPtr}-${index}`} role="listitem" className="composer-part-slot">
            {showDropBefore && <div className="composer-drop-indicator" aria-hidden="true" />}

            {insertBeforeIndex === index && !readOnly && (
              <PartPickerBar
                label={`Insert before ${kindLabel} #${index + 1}`}
                allowedParts={allowedParts}
                parts={parts}
                countsByKind={countsByKind}
                maxItems={maxItems}
                depth={depth}
                totalRevisionParts={totalRevisionParts}
                readOnly={readOnly}
                containerPointer={pointer}
                onPick={chosenKind => handleInsertAt(index, chosenKind)}
                onCancel={() => setInsertBeforeIndex(null)}
              />
            )}

            <article
              id={partDomId}
              data-composer-part="true"
              data-part-id={part.id}
              data-part-kind={part.kind}
              data-part-index={index}
              data-container-pointer={pointer}
              className={`composer-part-card${isDragging ? " composer-part-dragging" : ""}${hasDescendantError ? " composer-part-invalid" : ""}${isCollapsed ? " composer-part-collapsed" : ""}`}
              aria-label={`${kindLabel} part ${index + 1}`}
            >
              <div
                className="composer-part-header"
                onKeyDown={e => {
                  if (readOnly) return
                  if (e.altKey && e.key === "ArrowUp" && index > 0) {
                    e.preventDefault()
                    handleMoveWithin(index, -1, "header")
                  } else if (e.altKey && e.key === "ArrowDown" && index < parts.length - 1) {
                    e.preventDefault()
                    handleMoveWithin(index, 1, "header")
                  }
                }}
              >
                <div className="composer-part-identity">
                  {!readOnly && (
                    <button
                      type="button"
                      className="composer-drag-handle"
                      data-part-control="drag"
                      aria-label={`Drag to reorder ${kindLabel} ${index + 1}`}
                      title="Drag to reorder"
                      onPointerDown={e => composer.startPartDrag(e, {
                        partId: part.id,
                        partKind: part.kind,
                        partLabel: kindLabel,
                        sourceContainerPointer: pointer,
                        sourceContainerPath: keyPath,
                        sourceIndex: index,
                        sourcePartPointer: partPtr,
                        extraDepth,
                      })}
                    >
                      <GripVertical aria-hidden="true" />
                    </button>
                  )}

                  <button
                    type="button"
                    className="composer-part-toggle"
                    data-part-control="header"
                    aria-expanded={!isCollapsed}
                    onClick={() => composer.onToggleCollapse(part.id)}
                  >
                    {isCollapsed ? <ChevronRight aria-hidden="true" /> : <ChevronDown aria-hidden="true" />}
                    <span className="composer-part-kind-badge">{kindLabel}</span>
                    <span className="composer-part-index">#{index + 1}</span>
                    {isCollapsed && (
                      <span className="composer-part-summary"><bdi>{summarizePart(part, pk)}</bdi></span>
                    )}
                  </button>

                  {part.id && (
                    <code className="composer-part-id" title={`Part ID: ${part.id}`}>{part.id}</code>
                  )}
                </div>

                {!readOnly && (
                  <div className="composer-part-actions">
                    <button
                      type="button"
                      className="composer-icon-btn"
                      disabled={atMaxTotal || atMaxDepth || totalRevisionParts + 1 > MAX_PARTS_PER_REVISION}
                      aria-expanded={insertBeforeIndex === index}
                      aria-label={`Insert part before ${kindLabel} ${index + 1}`}
                      title="Insert part before"
                      onClick={() => setInsertBeforeIndex(prev => (prev === index ? null : index))}
                    >
                      <Plus aria-hidden="true" />
                    </button>
                    <button
                      type="button"
                      className="composer-icon-btn"
                      data-part-control="move-up"
                      disabled={index === 0}
                      aria-label={`Move ${kindLabel} ${index + 1} up`}
                      title="Move up (Alt+Up)"
                      onClick={() => handleMoveWithin(index, -1, "move-up")}
                    >
                      <ArrowUp aria-hidden="true" />
                    </button>
                    <button
                      type="button"
                      className="composer-icon-btn"
                      data-part-control="move-down"
                      disabled={index === parts.length - 1}
                      aria-label={`Move ${kindLabel} ${index + 1} down`}
                      title="Move down (Alt+Down)"
                      onClick={() => handleMoveWithin(index, 1, "move-down")}
                    >
                      <ArrowDown aria-hidden="true" />
                    </button>
                    {moveTargets.length > 0 && (
                      <button
                        type="button"
                        className="composer-icon-btn"
                        data-part-control="move-to"
                        aria-expanded={moveMenuPartId === part.id}
                        aria-label={`Move ${kindLabel} ${index + 1} into group`}
                        title="Move into group or container"
                        onClick={() => setMoveMenuPartId(prev => (prev === part.id ? null : part.id))}
                      >
                        <CornerDownRight aria-hidden="true" />
                      </button>
                    )}
                    <button
                      type="button"
                      className="composer-icon-btn"
                      data-part-control="duplicate"
                      disabled={!canDuplicate}
                      aria-label={`Duplicate ${kindLabel} ${index + 1}`}
                      title={canDuplicate ? "Duplicate part with fresh IDs" : "Cannot duplicate: limit reached"}
                      onClick={() => handleDuplicate(index)}
                    >
                      <Copy aria-hidden="true" />
                    </button>
                    <button
                      type="button"
                      className="composer-icon-btn composer-danger-icon-btn"
                      data-part-control="delete"
                      aria-label={`Delete ${kindLabel} ${index + 1}`}
                      title="Delete part"
                      onClick={() => handleDelete(index)}
                    >
                      <Trash2 aria-hidden="true" />
                    </button>
                  </div>
                )}
              </div>

              {moveMenuPartId === part.id && moveTargets.length > 0 && (
                <div className="composer-move-menu" role="region" aria-label={`Move ${kindLabel} ${index + 1} destination`}>
                  <div className="composer-move-menu-head">
                    <span>Move <strong>{kindLabel} #{index + 1}</strong> to container (preserves Part ID):</span>
                    <button
                      type="button"
                      className="entries-small-btn"
                      onClick={() => setMoveMenuPartId(null)}
                    >
                      Cancel
                    </button>
                  </div>
                  <div className="composer-move-menu-options">
                    {moveTargets.map(target => (
                      <button
                        key={target.containerPointer}
                        type="button"
                        className="composer-move-target-btn"
                        disabled={target.disabled}
                        title={target.reason}
                        onClick={() => handleMoveToContainer(index, target.containerPath, target.itemCount)}
                      >
                        <span>{target.label}</span>
                        <span className="composer-count-pill">
                          {target.disabled ? target.reason : `${target.itemCount} items`}
                        </span>
                      </button>
                    ))}
                  </div>
                </div>
              )}

              {partError && (
                <p className="form-field-error composer-part-error" role="alert">{partError}</p>
              )}

              {!isCollapsed && (
                <div className={`composer-part-body${isTwoColumnPart ? " composer-columns-grid" : ""}`}>
                  {pk ? (
                    <SchemaFieldsRenderer
                      fields={pk.fields}
                      draft={composer.draft}
                      errors={errors}
                      formDisabled={readOnly}
                      basePath={`${partPtr}/value`}
                      keyPath={[...keyPath, index, "value"]}
                      rawIntegerBase={part.id ? `@part:${part.id}` : `@part:idx_${index}`}
                      depth={depth + 1}
                      onChangeValue={onChangeValue}
                      onChangeInteger={onChangeInteger}
                    />
                  ) : (
                    <div className="form-preserved-box">
                      <p className="form-preserved-note">
                        Unknown part kind <code>{part.kind}</code> is preserved untouched on save.
                      </p>
                      <pre className="form-preserved-json">{JSON.stringify(part.value, null, 2)}</pre>
                    </div>
                  )}
                </div>
              )}
            </article>

            {showDropAfter && <div className="composer-drop-indicator" aria-hidden="true" />}
          </div>
        })
      )}
    </div>

    {!readOnly && allowedParts.length > 0 && (
      <PartPickerBar
        label={`Add part to ${field.label}`}
        allowedParts={allowedParts}
        parts={parts}
        countsByKind={countsByKind}
        maxItems={maxItems}
        depth={depth}
        totalRevisionParts={totalRevisionParts}
        readOnly={readOnly}
        containerPointer={pointer}
        isPrimaryAddBar
        onPick={chosenKind => handleInsertAt(parts.length, chosenKind)}
      />
    )}
  </div>
}
