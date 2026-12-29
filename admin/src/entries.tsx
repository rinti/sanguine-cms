import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react"
import { Link, useNavigate, useParams } from "react-router"
import {
  Archive,
  ArrowDown,
  ArrowUp,
  ChevronDown,
  ChevronRight,
  FileText,
  Folder,
  FolderOpen,
  FolderTree,
  LoaderCircle,
  MoveRight,
  Pencil,
  Plus,
  RefreshCw,
  ShieldAlert,
} from "lucide-react"
import type { Identity } from "./api"
import { Heading } from "./components"
import {
  EntriesError,
  entryDisplayTitle,
  entryStatus,
  type EntriesClient,
  type EntryDetail,
  type EntryStatus,
  type EntrySummary,
} from "./entries-api"
import {
  ArchiveEntryDialog,
  MoveEntryDialog,
  type MoveDestinationCandidate,
} from "./entries-dialogs"
import type { Policy, Powers } from "./policy"
import "./entries.css"

const ROOT_KEY = "__root__"
const PAGE_SIZE = 50

interface BranchState {
  items: EntrySummary[]
  hasMore: boolean
  loading: boolean
  loaded: boolean
  error: string
}

interface VisibleTreeNode {
  key: string
  entry: EntrySummary | null
  parentKey: string | null
  depth: number
  expanded: boolean
}

function StatusBadge({ status }: { status: EntryStatus }) {
  const cls = status === "Live"
    ? "entry-badge entry-badge-live"
    : status === "Live + Draft"
      ? "entry-badge entry-badge-live-draft"
      : status === "Archived"
        ? "entry-badge entry-badge-archived"
        : "entry-badge entry-badge-draft"
  return <span className={cls}>{status}</span>
}

function emptyBranch(): BranchState {
  return { items: [], hasMore: false, loading: false, loaded: false, error: "" }
}

export function EntriesExplorer({ user, entries, policy }: {
  user: Identity
  entries: EntriesClient
  policy: Policy
}) {
  const { id: routeEntryId } = useParams<{ id?: string }>()
  const navigate = useNavigate()

  const [rootId, setRootId] = useState<string | null>(null)
  const [includeArchived, setIncludeArchived] = useState(false)
  const [branches, setBranches] = useState<Record<string, BranchState>>({})
  const [expanded, setExpanded] = useState<Set<string>>(() => new Set([ROOT_KEY]))
  const [activeDetail, setActiveDetail] = useState<EntryDetail | null>(null)
  const [detailLoading, setDetailLoading] = useState(false)
  const [detailError, setDetailError] = useState<{ status: number, code: string, message: string } | null>(null)
  const [capsByKey, setCapsByKey] = useState<Record<string, Powers>>({})

  const [notice, setNotice] = useState("")
  const [actionError, setActionError] = useState<{ message: string, isConflict: boolean } | null>(null)
  const [busyActionId, setBusyActionId] = useState<string | null>(null)

  const [moveTarget, setMoveTarget] = useState<EntrySummary | null>(null)
  const [archiveTarget, setArchiveTarget] = useState<EntrySummary | null>(null)
  const [archiving, setArchiving] = useState(false)

  const [reloadTick, setReloadTick] = useState(0)
  const [focusedTreeKey, setFocusedTreeKey] = useState<string>(ROOT_KEY)

  const branchesRef = useRef(branches)
  branchesRef.current = branches
  const expandedRef = useRef(expanded)
  expandedRef.current = expanded
  const capsRef = useRef(capsByKey)
  capsRef.current = capsByKey
  const branchControllersRef = useRef<Map<string, AbortController>>(new Map())

  const treeItemRefs = useRef<Map<string, HTMLDivElement>>(new Map())
  const childButtonRefs = useRef<Map<string, HTMLButtonElement>>(new Map())
  const dialogTriggerRef = useRef<HTMLElement | null>(null)
  const anyDialogOpen = moveTarget !== null || archiveTarget !== null
  const prevDialogOpenRef = useRef(false)

  // Restore focus to the button that opened a dialog once it closes.
  useLayoutEffect(() => {
    if (prevDialogOpenRef.current && !anyDialogOpen) {
      const trigger = dialogTriggerRef.current
      dialogTriggerRef.current = null
      if (trigger && trigger.isConnected) trigger.focus()
    }
    prevDialogOpenRef.current = anyDialogOpen
  }, [anyDialogOpen])

  // Abort any in-flight branch requests on unmount or session end.
  useEffect(() => {
    const abortAll = () => {
      for (const ctrl of branchControllersRef.current.values()) ctrl.abort()
      branchControllersRef.current.clear()
    }
    entries.signal.addEventListener("abort", abortAll, { once: true })
    return () => {
      entries.signal.removeEventListener("abort", abortAll)
      abortAll()
    }
  }, [entries])

  const isViewingRoot = !routeEntryId
    || (rootId !== null && routeEntryId === rootId)
    || (activeDetail !== null && activeDetail.parent_id === null)

  const activeBranchKey = isViewingRoot ? ROOT_KEY : routeEntryId!
  const activeBranch = branches[activeBranchKey] ?? emptyBranch()

  const toBranchKey = useCallback(
    (parentId: string | null): string => (!parentId || (rootId !== null && parentId === rootId) ? ROOT_KEY : parentId),
    [rootId],
  )

  // Fetch one branch (lazy-loaded on demand or explicitly refreshed).
  const fetchBranch = useCallback(async (
    branchKey: string,
    opts: { offset?: number, append?: boolean, includeArchivedOverride?: boolean } = {},
  ) => {
    const offset = opts.offset ?? 0
    const append = opts.append ?? false
    const withArchived = opts.includeArchivedOverride ?? includeArchived

    const previous = branchControllersRef.current.get(branchKey)
    if (previous) previous.abort()
    const controller = new AbortController()
    branchControllersRef.current.set(branchKey, controller)

    setBranches(prev => {
      const existing = prev[branchKey] ?? emptyBranch()
      return {
        ...prev,
        [branchKey]: {
          ...existing,
          loading: true,
          error: "",
        },
      }
    })

    try {
      const page = await entries.listChildren({
        parent_id: branchKey === ROOT_KEY ? undefined : branchKey,
        include_archived: withArchived,
        limit: PAGE_SIZE,
        offset,
      }, controller.signal)
      if (controller.signal.aborted) return

      if (branchKey === ROOT_KEY) {
        setRootId(page.parent_id)
      }

      let items = page.items
      let hasMore = page.has_more

      // If caller lacks view_draft on Space root and has no direct children of root,
      // check whether they have view_draft on deeper nested branches so those remain discoverable.
      if (branchKey === ROOT_KEY && !append && offset === 0 && page.parent_id === null && items.length === 0) {
        try {
          const visibleIds = await policy.visibleTargets("entry", "view_draft", controller.signal)
          if (controller.signal.aborted) return
          if (visibleIds.length > 0) {
            const visibleSet = new Set(visibleIds)
            const sample = visibleIds.slice(0, PAGE_SIZE)
            const details = await Promise.all(
              sample.map(id => entries.getEntry(id, controller.signal).catch(() => null)),
            )
            if (controller.signal.aborted) return
            const rootsOnly: EntrySummary[] = []
            for (const detail of details) {
              if (!detail) continue
              if (!withArchived && detail.archived_at !== null) continue
              if (!detail.parent_id || !visibleSet.has(detail.parent_id)) {
                rootsOnly.push(detail)
              }
            }
            rootsOnly.sort((a, b) => a.position - b.position || a.id.localeCompare(b.id))
            items = rootsOnly
            hasMore = visibleIds.length > PAGE_SIZE
          }
        } catch {
          // Keep empty list when target discovery is unavailable.
        }
      }

      if (controller.signal.aborted) return
      setBranches(prev => {
        const existing = prev[branchKey] ?? emptyBranch()
        const merged = append
          ? [...existing.items, ...items.filter(item => !existing.items.some(prevItem => prevItem.id === item.id))]
          : items
        return {
          ...prev,
          [branchKey]: {
            items: merged,
            hasMore,
            loading: false,
            loaded: true,
            error: "",
          },
        }
      })
    } catch (err) {
      if (controller.signal.aborted) return
      const message = err instanceof EntriesError
        ? err.message
        : "Could not load entries. Refresh and try again."
      setBranches(prev => {
        const existing = prev[branchKey] ?? emptyBranch()
        return {
          ...prev,
          [branchKey]: {
            ...existing,
            loading: false,
            loaded: true,
            error: message,
          },
        }
      })
    } finally {
      if (branchControllersRef.current.get(branchKey) === controller) {
        branchControllersRef.current.delete(branchKey)
      }
    }
  }, [entries, policy, includeArchived])

  // Initial load and full refresh (on includeArchived toggle or reloadTick).
  useEffect(() => {
    setCapsByKey({})
    setBranches({})
    void fetchBranch(ROOT_KEY, { includeArchivedOverride: includeArchived })
    for (const key of expandedRef.current) {
      if (key !== ROOT_KEY) {
        void fetchBranch(key, { includeArchivedOverride: includeArchived })
      }
    }
  }, [fetchBranch, includeArchived, reloadTick])

  // Load selected Entry detail on deep link / navigation to /admin/entries/:id.
  useEffect(() => {
    if (!routeEntryId) {
      setActiveDetail(null)
      setDetailLoading(false)
      setDetailError(null)
      setFocusedTreeKey(ROOT_KEY)
      return
    }

    const controller = new AbortController()
    setDetailLoading(true)
    setDetailError(null)
    setActionError(null)

    entries.getEntry(routeEntryId, controller.signal).then(detail => {
      if (controller.signal.aborted) return
      setActiveDetail(detail)
      setDetailLoading(false)
      setFocusedTreeKey(detail.parent_id === null ? ROOT_KEY : detail.id)

      // Expand only the authorized ancestor chain so deep links reveal the selected Entry
      // without eagerly loading unrelated sibling branches.
      const ancestorIds: string[] = []
      for (const crumb of detail.breadcrumbs) {
        if (crumb.slug === "" && detail.breadcrumbs[0]?.id === crumb.id) {
          setRootId(crumb.id)
          continue
        }
        ancestorIds.push(crumb.id)
      }
      if (detail.parent_id === null) {
        setRootId(detail.id)
      }

      if (ancestorIds.length > 0) {
        setExpanded(prev => {
          const next = new Set(prev)
          next.add(ROOT_KEY)
          for (const id of ancestorIds) next.add(id)
          return next
        })
        for (const id of ancestorIds) {
          if (!branchesRef.current[id]?.loaded && !branchesRef.current[id]?.loading) {
            void fetchBranch(id)
          }
        }
      }

      // Ensure the active Entry's direct children are loaded for the right-hand listing.
      const targetBranchKey = detail.parent_id === null ? ROOT_KEY : detail.id
      if (!branchesRef.current[targetBranchKey]?.loaded && !branchesRef.current[targetBranchKey]?.loading) {
        void fetchBranch(targetBranchKey)
      }
    }).catch(err => {
      if (controller.signal.aborted) return
      setActiveDetail(null)
      setDetailLoading(false)
      if (err instanceof EntriesError) {
        setDetailError({ status: err.status, code: err.code, message: err.message })
      } else {
        setDetailError({
          status: 500,
          code: "internal_error",
          message: "Could not load this Entry. Check your connection and refresh.",
        })
      }
    })

    return () => controller.abort()
  }, [routeEntryId, entries, fetchBranch, reloadTick])

  // Fetch capabilities for Space root and active Entry.
  useEffect(() => {
    const controller = new AbortController()
    const requests: Promise<void>[] = []

    if (!capsRef.current[ROOT_KEY]) {
      const rootScope = rootId
        ? { kind: "entry" as const, id: rootId }
        : { kind: "space" as const, id: user.space_id }
      requests.push(
        policy.capabilities(rootScope, user.principal_id, controller.signal).then(powers => {
          if (controller.signal.aborted) return
          setCapsByKey(prev => ({ ...prev, [ROOT_KEY]: powers }))
        }).catch(() => {}),
      )
    }

    if (routeEntryId && activeDetail && activeDetail.parent_id !== null && !capsRef.current[routeEntryId]) {
      requests.push(
        policy.capabilities({ kind: "entry", id: routeEntryId }, user.principal_id, controller.signal).then(powers => {
          if (controller.signal.aborted) return
          setCapsByKey(prev => ({ ...prev, [routeEntryId]: powers }))
        }).catch(() => {}),
      )
    }

    void Promise.all(requests)
    return () => controller.abort()
  }, [policy, user.space_id, user.principal_id, rootId, routeEntryId, activeDetail, reloadTick])

  // Fetch per-child capabilities when the active parent does not already inherit move + delete.
  useEffect(() => {
    const parentCaps = capsByKey[activeBranchKey]
    const parentHasAllRowActions = parentCaps?.actions.includes("move") && parentCaps?.actions.includes("delete")
    if (parentHasAllRowActions) return

    const missing = activeBranch.items.filter(item => !capsRef.current[item.id])
    if (missing.length === 0) return

    const controller = new AbortController()
    Promise.all(
      missing.map(item =>
        policy.capabilities({ kind: "entry", id: item.id }, user.principal_id, controller.signal)
          .then(powers => [item.id, powers] as const)
          .catch(() => null),
      ),
    ).then(results => {
      if (controller.signal.aborted) return
      const updates: Record<string, Powers> = {}
      for (const pair of results) {
        if (pair) updates[pair[0]] = pair[1]
      }
      if (Object.keys(updates).length > 0) {
        setCapsByKey(prev => ({ ...prev, ...updates }))
      }
    })

    return () => controller.abort()
  }, [activeBranchKey, activeBranch.items, capsByKey, policy, user.principal_id])

  // Re-fetch root capabilities once rootId becomes known (more accurate than space-only scope).
  useEffect(() => {
    if (!rootId) return
    const controller = new AbortController()
    policy.capabilities({ kind: "entry", id: rootId }, user.principal_id, controller.signal)
      .then(powers => {
        if (controller.signal.aborted) return
        setCapsByKey(prev => ({ ...prev, [ROOT_KEY]: powers, [rootId]: powers }))
      })
      .catch(() => {})
    return () => controller.abort()
  }, [rootId, policy, user.principal_id, reloadTick])

  const parentCaps = capsByKey[activeBranchKey]
  const canCreateHere = (parentCaps?.actions.includes("create") ?? false)
    && (!activeDetail || activeDetail.archived_at === null)
  const canReorderHere = (parentCaps?.actions.includes("move") ?? false)
    && (!activeDetail || activeDetail.archived_at === null)

  function canMoveChild(item: EntrySummary): boolean {
    if (item.archived_at !== null) return false
    const own = capsByKey[item.id]
    if (own) return own.actions.includes("move")
    return parentCaps?.actions.includes("move") ?? false
  }

  function canDeleteChild(item: EntrySummary): boolean {
    if (item.archived_at !== null) return false
    const own = capsByKey[item.id]
    if (own) return own.actions.includes("delete")
    return parentCaps?.actions.includes("delete") ?? false
  }

  const canEditActive = activeDetail !== null
    && activeDetail.archived_at === null
    && (capsByKey[activeDetail.id]?.can_edit ?? false)

  const canMoveActive = activeDetail !== null
    && activeDetail.parent_id !== null
    && activeDetail.archived_at === null
    && (capsByKey[activeDetail.id]?.actions.includes("move") ?? false)

  const canDeleteActive = activeDetail !== null
    && activeDetail.parent_id !== null
    && activeDetail.archived_at === null
    && (capsByKey[activeDetail.id]?.actions.includes("delete") ?? false)

  // Flatten visible tree nodes for WAI-ARIA keyboard navigation.
  const visibleTreeNodes = useMemo<VisibleTreeNode[]>(() => {
    const list: VisibleTreeNode[] = []
    const rootExpanded = expanded.has(ROOT_KEY)
    list.push({
      key: ROOT_KEY,
      entry: null,
      parentKey: null,
      depth: 0,
      expanded: rootExpanded,
    })

    const visited = new Set<string>([ROOT_KEY])
    function walk(parentKey: string, depth: number) {
      const branch = branches[parentKey]
      if (!branch) return
      for (const item of branch.items) {
        if (visited.has(item.id)) continue
        visited.add(item.id)
        const isExp = expanded.has(item.id)
        list.push({
          key: item.id,
          entry: item,
          parentKey,
          depth,
          expanded: isExp,
        })
        if (isExp) walk(item.id, depth + 1)
      }
    }

    if (rootExpanded) walk(ROOT_KEY, 1)
    return list
  }, [branches, expanded])

  // Build candidate destination parents for the Move dialog from loaded tree branches.
  const moveCandidates = useMemo<MoveDestinationCandidate[]>(() => {
    if (!moveTarget) return []
    const out: MoveDestinationCandidate[] = []
    const seen = new Set<string>()

    if (rootId) {
      seen.add(rootId)
      const rootBranch = branches[ROOT_KEY]
      out.push({
        id: rootId,
        title: "Space root",
        slug: "",
        depth: 0,
        isRoot: true,
        isCurrentParent: moveTarget.parent_id === rootId,
        isDescendantOrSelf: moveTarget.id === rootId,
        archived: false,
        knownChildCount: rootBranch?.loaded ? rootBranch.items.length : null,
      })
    }

    function walk(parentKey: string, depth: number, insideTarget: boolean) {
      const branch = branches[parentKey]
      if (!branch) return
      for (const item of branch.items) {
        if (seen.has(item.id)) continue
        seen.add(item.id)
        const isSelfOrDesc = insideTarget || item.id === moveTarget!.id
        const childBranch = branches[item.id]
        out.push({
          id: item.id,
          title: entryDisplayTitle(item),
          slug: item.slug,
          depth,
          isRoot: false,
          isCurrentParent: moveTarget!.parent_id === item.id,
          isDescendantOrSelf: isSelfOrDesc,
          archived: item.archived_at !== null,
          knownChildCount: childBranch?.loaded ? childBranch.items.length : null,
        })
        walk(item.id, depth + 1, isSelfOrDesc)
      }
    }

    walk(ROOT_KEY, rootId ? 1 : 0, false)

    // Include any authorized breadcrumb ancestors if not already visited.
    if (activeDetail) {
      for (const crumb of activeDetail.breadcrumbs) {
        if (seen.has(crumb.id)) continue
        seen.add(crumb.id)
        const b = branches[crumb.id]
        out.push({
          id: crumb.id,
          title: crumb.title || crumb.slug || "Space root",
          slug: crumb.slug,
          depth: crumb.slug === "" ? 0 : 1,
          isRoot: crumb.slug === "",
          isCurrentParent: moveTarget.parent_id === crumb.id,
          isDescendantOrSelf: moveTarget.id === crumb.id,
          archived: false,
          knownChildCount: b?.loaded ? b.items.length : null,
        })
      }
    }

    return out
  }, [moveTarget, rootId, branches, activeDetail])

  // Compute breadcrumb chain (excluding duplicate Space root entry).
  const displayBreadcrumbs = useMemo(() => {
    if (!activeDetail || activeDetail.parent_id === null) return []
    return activeDetail.breadcrumbs.filter((crumb, idx) => {
      if (rootId && crumb.id === rootId) return false
      if (idx === 0 && crumb.slug === "") return false
      return true
    })
  }, [activeDetail, rootId])

  const selectNode = useCallback((key: string) => {
    setActionError(null)
    setNotice("")
    setFocusedTreeKey(key)
    if (key === ROOT_KEY) {
      navigate("/entries")
    } else {
      navigate(`/entries/${encodeURIComponent(key)}`)
    }
  }, [navigate])

  const toggleExpand = useCallback((key: string) => {
    setExpanded(prev => {
      const next = new Set(prev)
      if (next.has(key)) {
        next.delete(key)
      } else {
        next.add(key)
        if (!branchesRef.current[key]?.loaded && !branchesRef.current[key]?.loading) {
          void fetchBranch(key)
        }
      }
      return next
    })
  }, [fetchBranch])

  const focusTreeKey = useCallback((key: string) => {
    setFocusedTreeKey(key)
    const el = treeItemRefs.current.get(key)
    if (el) {
      el.focus()
    } else {
      requestAnimationFrame(() => {
        treeItemRefs.current.get(key)?.focus()
      })
    }
  }, [])

  function handleTreeKeyDown(event: React.KeyboardEvent, node: VisibleTreeNode, index: number) {
    switch (event.key) {
      case "ArrowDown": {
        event.preventDefault()
        const next = visibleTreeNodes[index + 1]
        if (next) focusTreeKey(next.key)
        break
      }
      case "ArrowUp": {
        event.preventDefault()
        const prev = visibleTreeNodes[index - 1]
        if (prev) focusTreeKey(prev.key)
        break
      }
      case "Home": {
        event.preventDefault()
        const first = visibleTreeNodes[0]
        if (first) focusTreeKey(first.key)
        break
      }
      case "End": {
        event.preventDefault()
        const last = visibleTreeNodes[visibleTreeNodes.length - 1]
        if (last) focusTreeKey(last.key)
        break
      }
      case "ArrowRight": {
        event.preventDefault()
        if (!node.expanded) {
          toggleExpand(node.key)
        } else {
          const firstChild = visibleTreeNodes[index + 1]
          if (firstChild && firstChild.parentKey === node.key) {
            focusTreeKey(firstChild.key)
          }
        }
        break
      }
      case "ArrowLeft": {
        event.preventDefault()
        if (node.expanded && node.key !== ROOT_KEY) {
          toggleExpand(node.key)
        } else if (node.parentKey) {
          focusTreeKey(node.parentKey)
        }
        break
      }
      case "Enter":
      case " ": {
        event.preventDefault()
        selectNode(node.key)
        break
      }
    }
  }

  function handleChildRowKeyDown(event: React.KeyboardEvent, index: number) {
    const items = activeBranch.items
    if (items.length === 0) return
    let targetIndex: number | null = null
    switch (event.key) {
      case "ArrowDown":
        targetIndex = Math.min(items.length - 1, index + 1)
        break
      case "ArrowUp":
        targetIndex = Math.max(0, index - 1)
        break
      case "Home":
        targetIndex = 0
        break
      case "End":
        targetIndex = items.length - 1
        break
      default:
        return
    }
    event.preventDefault()
    const target = items[targetIndex]
    if (target) childButtonRefs.current.get(target.id)?.focus()
  }

  function handleRefresh() {
    setActionError(null)
    setNotice("")
    setReloadTick(t => t + 1)
  }

  function openCreateForm() {
    setActionError(null)
    setNotice("")
    if (!isViewingRoot && activeDetail) {
      navigate(`/entries/new?parent=${encodeURIComponent(activeDetail.id)}`)
    } else {
      navigate("/entries/new")
    }
  }

  function openMoveDialog(item: EntrySummary, trigger: HTMLElement | null) {
    dialogTriggerRef.current = trigger
    setActionError(null)
    setNotice("")
    setMoveTarget(item)
  }

  function openArchiveDialog(item: EntrySummary, trigger: HTMLElement | null) {
    dialogTriggerRef.current = trigger
    setActionError(null)
    setNotice("")
    setArchiveTarget(item)
  }

  async function handleReorder(item: EntrySummary, direction: -1 | 1, index: number) {
    const neighbor = activeBranch.items[index + direction]
    if (!neighbor || busyActionId) return
    const destinationParentId = item.parent_id ?? rootId
    if (!destinationParentId) return

    const controller = new AbortController()
    setBusyActionId(item.id)
    setActionError(null)
    setNotice("")

    try {
      await entries.moveEntry(item.id, {
        expected_version: item.version,
        destination_parent_id: destinationParentId,
        position: neighbor.position,
      }, controller.signal)
      await fetchBranch(activeBranchKey)
      setNotice(`Reordered “${entryDisplayTitle(item)}”.`)
    } catch (err) {
      if (err instanceof DOMException && err.name === "AbortError") return
      if (err instanceof EntriesError) {
        setActionError({ message: err.message, isConflict: err.status === 409 })
      } else {
        setActionError({ message: "Could not reorder Entry. Refresh and try again.", isConflict: false })
      }
    } finally {
      setBusyActionId(null)
    }
  }

  async function handleConfirmArchive() {
    if (!archiveTarget || archiving) return
    const target = archiveTarget
    const controller = new AbortController()
    setArchiving(true)
    setActionError(null)
    setNotice("")

    try {
      await entries.archiveEntry(target.id, target.version, controller.signal)
      setArchiveTarget(null)
      setArchiving(false)

      const rawParentKey = toBranchKey(target.parent_id)
      const parentVisible = rawParentKey === ROOT_KEY
        || Boolean(branchesRef.current[rawParentKey])
        || (activeDetail?.breadcrumbs.some(c => c.id === target.parent_id) ?? false)
      const refreshKey = parentVisible ? rawParentKey : ROOT_KEY
      const archivedActive = activeDetail?.id === target.id

      if (archivedActive) {
        if (refreshKey === ROOT_KEY) {
          navigate("/entries", { replace: true })
        } else {
          navigate(`/entries/${encodeURIComponent(refreshKey)}`, { replace: true })
        }
      }
      await fetchBranch(refreshKey)
      setNotice(`Archived “${entryDisplayTitle(target)}”.`)
    } catch (err) {
      if (err instanceof DOMException && err.name === "AbortError") return
      setArchiveTarget(null)
      setArchiving(false)
      // Retain current selection on conflict or permission failure!
      if (err instanceof EntriesError) {
        setActionError({ message: err.message, isConflict: err.status === 409 })
      } else {
        setActionError({ message: "Could not archive Entry. Refresh and try again.", isConflict: false })
      }
    }
  }

  async function handleMoved(moved: EntryDetail, oldParentId: string | null, destinationParentId: string) {
    setMoveTarget(null)
    const rawOldKey = toBranchKey(oldParentId)
    const oldKey = (rawOldKey === ROOT_KEY || branchesRef.current[rawOldKey]) ? rawOldKey : ROOT_KEY
    const newKey = toBranchKey(destinationParentId)

    setExpanded(prev => {
      const next = new Set(prev)
      next.add(ROOT_KEY)
      next.add(newKey)
      return next
    })

    if (activeDetail?.id === moved.id) {
      setActiveDetail(moved)
    }

    const refreshes: Promise<void>[] = [fetchBranch(oldKey)]
    if (newKey !== oldKey) refreshes.push(fetchBranch(newKey))
    await Promise.all(refreshes)
    setNotice(`Moved “${entryDisplayTitle(moved)}”.`)
  }

  function handleMoveFailure(error: EntriesError) {
    setMoveTarget(null)
    // Retain current selection and surface an actionable conflict / error prompt.
    setActionError({ message: error.message, isConflict: error.status === 409 })
  }

  // Recursive accessible tree renderer.
  const visibleIndexByKey = useMemo(() => {
    const map = new Map<string, number>()
    visibleTreeNodes.forEach((node, idx) => map.set(node.key, idx))
    return map
  }, [visibleTreeNodes])

  const effectiveFocusKey = visibleIndexByKey.has(focusedTreeKey)
    ? focusedTreeKey
    : (visibleIndexByKey.has(activeBranchKey) ? activeBranchKey : ROOT_KEY)

  function renderTreeBranch(parentKey: string, depth: number) {
    const branch = branches[parentKey]
    if (!branch) return null

    if (branch.loading && !branch.loaded) {
      return <div className="entries-tree-note" style={{ paddingLeft: `${0.6 + depth * 1.05}rem` }} role="status">
        <LoaderCircle className="spin" /> Loading…
      </div>
    }
    if (branch.error) {
      return <div className="entries-tree-note" style={{ paddingLeft: `${0.6 + depth * 1.05}rem` }} role="alert">
        {branch.error}
      </div>
    }
    if (branch.loaded && branch.items.length === 0) {
      if (parentKey === ROOT_KEY) {
        return <div className="entries-tree-note" style={{ paddingLeft: `${0.6 + depth * 1.05}rem` }}>
          No entries yet
        </div>
      }
      return <div className="entries-tree-note" style={{ paddingLeft: `${0.6 + depth * 1.05}rem` }}>
        No child entries
      </div>
    }

    return <ul role="group">
      {branch.items.map(item => {
        const isExp = expanded.has(item.id)
        const isSelected = activeBranchKey === item.id && !detailError
        const idx = visibleIndexByKey.get(item.id) ?? 0
        const node = visibleTreeNodes[idx]
        const title = entryDisplayTitle(item)
        const status = entryStatus(item)
        return <li key={item.id} role="none">
          <div
            ref={el => {
              if (el) treeItemRefs.current.set(item.id, el)
              else treeItemRefs.current.delete(item.id)
            }}
            role="treeitem"
            aria-level={depth + 1}
            aria-expanded={isExp}
            aria-selected={isSelected}
            tabIndex={effectiveFocusKey === item.id ? 0 : -1}
            className={isSelected ? "entries-tree-item-row selected" : "entries-tree-item-row"}
            style={{ paddingLeft: `${0.4 + depth * 1.0}rem` }}
            onClick={() => selectNode(item.id)}
            onKeyDown={e => node && handleTreeKeyDown(e, node, idx)}
          >
            <button
              type="button"
              tabIndex={-1}
              className="entries-tree-chevron"
              aria-label={isExp ? `Collapse ${title}` : `Expand ${title}`}
              onClick={e => {
                e.stopPropagation()
                toggleExpand(item.id)
              }}
            >
              {isExp ? <ChevronDown /> : <ChevronRight />}
            </button>
            {isExp ? <FolderOpen aria-hidden="true" /> : <FileText aria-hidden="true" />}
            <span className="entries-tree-label"><bdi>{title}</bdi></span>
            <span className="entries-tree-meta">
              <StatusBadge status={status} />
            </span>
          </div>
          {isExp && renderTreeBranch(item.id, depth + 1)}
        </li>
      })}
      {branch.hasMore && (
        <li role="none" style={{ paddingLeft: `${0.6 + depth * 1.05}rem` }}>
          <button
            type="button"
            className="entries-small-btn entries-tree-more"
            disabled={branch.loading}
            onClick={() => void fetchBranch(parentKey, { offset: branch.items.length, append: true })}
          >
            {branch.loading ? <><LoaderCircle className="spin" />Loading…</> : "Load more"}
          </button>
        </li>
      )}
    </ul>
  }

  const rootNode = visibleTreeNodes[0]
  const rootSelected = isViewingRoot && !detailError
  const activeTitle = isViewingRoot
    ? "Space root"
    : (activeDetail ? entryDisplayTitle(activeDetail) : "Entry")

  return <div className="entries-explorer">
    <div className="entries-header-row">
      <Heading>Content</Heading>
      <div className="entries-header-actions">
        <label className="entries-toggle-archived">
          <input
            type="checkbox"
            checked={includeArchived}
            onChange={e => {
              setIncludeArchived(e.target.checked)
              setActionError(null)
              setNotice("")
            }}
          />
          Show archived
        </label>
        <button type="button" className="entries-secondary-btn" onClick={handleRefresh}>
          <RefreshCw /> Refresh
        </button>
      </div>
    </div>

    <nav className="entries-breadcrumbs" aria-label="Entry breadcrumb">
      <ol>
        <li>
          {isViewingRoot && !detailError ? (
            <span aria-current="page">Space root</span>
          ) : (
            <button type="button" onClick={() => selectNode(ROOT_KEY)}>Space root</button>
          )}
        </li>
        {!detailError && displayBreadcrumbs.map(crumb => (
          <li key={crumb.id}>
            <ChevronRight aria-hidden="true" />
            <button type="button" onClick={() => selectNode(crumb.id)}>
              <bdi>{crumb.title || crumb.slug}</bdi>
            </button>
          </li>
        ))}
        {!isViewingRoot && !detailError && activeDetail && (
          <li>
            <ChevronRight aria-hidden="true" />
            <span aria-current="page"><bdi>{entryDisplayTitle(activeDetail)}</bdi></span>
          </li>
        )}
      </ol>
    </nav>

    {(actionError || notice) && (
      <div className="entries-feedback">
        {actionError && (
          <div className="entries-alert" role="alert">
            <p>{actionError.message}</p>
            <button type="button" className="entries-small-btn" onClick={handleRefresh}>
              <RefreshCw /> Refresh latest state
            </button>
          </div>
        )}
        {notice && (
          <div className="entries-notice" role="status">{notice}</div>
        )}
      </div>
    )}

    <div className="entries-layout">
      <section className="entries-tree-pane" aria-label="Entry tree">
        <div className="entries-pane-head">
          <h2>Entry tree</h2>
        </div>
        <ul className="entries-tree" role="tree" aria-label="Entry tree">
          <li role="none">
            <div
              ref={el => {
                if (el) treeItemRefs.current.set(ROOT_KEY, el)
                else treeItemRefs.current.delete(ROOT_KEY)
              }}
              role="treeitem"
              aria-level={1}
              aria-expanded={expanded.has(ROOT_KEY)}
              aria-selected={rootSelected}
              tabIndex={effectiveFocusKey === ROOT_KEY ? 0 : -1}
              className={rootSelected ? "entries-tree-item-row selected" : "entries-tree-item-row"}
              onClick={() => selectNode(ROOT_KEY)}
              onKeyDown={e => rootNode && handleTreeKeyDown(e, rootNode, 0)}
            >
              <button
                type="button"
                tabIndex={-1}
                className="entries-tree-chevron"
                aria-label={expanded.has(ROOT_KEY) ? "Collapse Space root" : "Expand Space root"}
                onClick={e => {
                  e.stopPropagation()
                  toggleExpand(ROOT_KEY)
                }}
              >
                {expanded.has(ROOT_KEY) ? <ChevronDown /> : <ChevronRight />}
              </button>
              <Folder aria-hidden="true" />
              <span className="entries-tree-label">Space root</span>
            </div>
            {expanded.has(ROOT_KEY) && renderTreeBranch(ROOT_KEY, 1)}
          </li>
        </ul>
      </section>

      <section className="entries-main-pane" aria-label="Child entries">
        {detailLoading ? (
          <div className="entries-loading-state" role="status">
            <LoaderCircle className="spin" />
            <p>Loading entry…</p>
          </div>
        ) : detailError ? (
          <div className="entries-empty-state" role="alert">
            <ShieldAlert aria-hidden="true" />
            <h2>Entry unavailable</h2>
            <p>{detailError.message}</p>
            <div className="entries-empty-actions">
              <button type="button" className="action" onClick={() => selectNode(ROOT_KEY)}>
                Back to Space root
              </button>
              <button type="button" className="entries-secondary-btn" onClick={handleRefresh}>
                <RefreshCw /> Refresh
              </button>
            </div>
          </div>
        ) : (
          <>
            <div className="entries-active-header">
              <div className="entries-active-top">
                <div className="entries-active-title-wrap">
                  <div className="entries-active-title-line">
                    <h2><bdi>{activeTitle}</bdi></h2>
                    {activeDetail && <StatusBadge status={entryStatus(activeDetail)} />}
                  </div>
                  <div className="entries-active-meta">
                    {activeDetail ? (
                      <>
                        <span>Slug <code><bdi>/{activeDetail.slug}</bdi></code></span>
                        <span>Type <code>{activeDetail.type_key}</code> v{activeDetail.schema_version}</span>
                        <span>Version {activeDetail.version}</span>
                        <span>Locale <code>{activeDetail.locale}</code></span>
                        {activeDetail.published_path && (
                          <span>Published path <code><bdi>{activeDetail.published_path}</bdi></code></span>
                        )}
                      </>
                    ) : (
                      <span>Top-level entries in Space <code>{user.space_id}</code></span>
                    )}
                  </div>
                </div>

                <div className="entries-active-actions">
                  {canCreateHere && (
                    <button
                      type="button"
                      className="action"
                      onClick={openCreateForm}
                    >
                      <Plus /> {isViewingRoot ? "New entry" : "New child entry"}
                    </button>
                  )}
                  {activeDetail && (
                    <button
                      type="button"
                      className="entries-secondary-btn"
                      onClick={() => navigate(`/entries/${encodeURIComponent(activeDetail.id)}/edit`)}
                    >
                      <Pencil /> {canEditActive ? "Edit draft" : "View draft"}
                    </button>
                  )}
                  {activeDetail && activeDetail.parent_id !== null && canMoveActive && (
                    <button
                      type="button"
                      className="entries-secondary-btn"
                      onClick={e => openMoveDialog(activeDetail, e.currentTarget)}
                    >
                      <MoveRight /> Move
                    </button>
                  )}
                  {activeDetail && activeDetail.parent_id !== null && canDeleteActive && (
                    <button
                      type="button"
                      className="entries-danger-btn"
                      onClick={e => openArchiveDialog(activeDetail, e.currentTarget)}
                    >
                      <Archive /> Archive
                    </button>
                  )}
                </div>
              </div>
            </div>

            <div className="entries-list-section">
              <div className="entries-list-heading">
                <h3>{isViewingRoot ? "Root entries" : "Child entries"}</h3>
                {activeBranch.loaded && activeBranch.items.length > 0 && (
                  <span className="entries-muted">
                    Showing {activeBranch.items.length}{activeBranch.hasMore ? "+" : ""}
                  </span>
                )}
              </div>

              {activeBranch.loading && !activeBranch.loaded ? (
                <div className="entries-loading-state" role="status">
                  <LoaderCircle className="spin" />
                  <p>Loading entries…</p>
                </div>
              ) : activeBranch.error ? (
                <div className="entries-alert" role="alert">
                  <p>{activeBranch.error}</p>
                  <button type="button" className="entries-small-btn" onClick={handleRefresh}>
                    <RefreshCw /> Refresh
                  </button>
                </div>
              ) : activeBranch.items.length === 0 ? (
                <div className="entries-empty-state">
                  <FolderTree aria-hidden="true" />
                  {isViewingRoot ? (
                    canCreateHere ? (
                      <>
                        <h3>No entries yet</h3>
                        <p>This Space root has no entries yet. Create your first entry to start building the tree.</p>
                        <div className="entries-empty-actions">
                          <button
                            type="button"
                            className="action"
                            onClick={openCreateForm}
                          >
                            <Plus /> Create first entry
                          </button>
                        </div>
                      </>
                    ) : (
                      <>
                        <h3>No accessible entries</h3>
                        <p>There are no entries you can view at this root. Refresh or check your permissions in Access.</p>
                        <div className="entries-empty-actions">
                          <button type="button" className="entries-secondary-btn" onClick={handleRefresh}>
                            <RefreshCw /> Refresh
                          </button>
                          <Link to="/access">View access</Link>
                        </div>
                      </>
                    )
                  ) : (
                    <>
                      <h3>No child entries yet</h3>
                      <p>
                        {activeDetail?.archived_at !== null
                          ? "This entry is archived and cannot accept new children."
                          : canCreateHere
                            ? "Add a child entry under this entry to grow this branch."
                            : "This entry has no visible child entries."}
                      </p>
                      {canCreateHere && (
                        <div className="entries-empty-actions">
                          <button
                            type="button"
                            className="action"
                            onClick={openCreateForm}
                          >
                            <Plus /> New child entry
                          </button>
                        </div>
                      )}
                    </>
                  )}
                </div>
              ) : (
                <>
                  <ul className="entries-child-list" role="list" aria-label="Child entries">
                    {activeBranch.items.map((item, index) => {
                      const title = entryDisplayTitle(item)
                      const status = entryStatus(item)
                      const isRowBusy = busyActionId !== null
                      const rowCanMove = canMoveChild(item)
                      const rowCanDelete = canDeleteChild(item)
                      const rowCanReorder = canReorderHere && rowCanMove

                      return <li key={item.id} className="entries-child-row">
                        <button
                          ref={el => {
                            if (el) childButtonRefs.current.set(item.id, el)
                            else childButtonRefs.current.delete(item.id)
                          }}
                          type="button"
                          className="entries-child-open"
                          onClick={() => selectNode(item.id)}
                          onKeyDown={e => handleChildRowKeyDown(e, index)}
                        >
                          <FileText aria-hidden="true" />
                          <span className="entries-child-info">
                            <span className="entries-child-title-row">
                              <span className="entries-child-title"><bdi>{title}</bdi></span>
                              <StatusBadge status={status} />
                            </span>
                            <span className="entries-child-sub">
                              <code><bdi>/{item.slug}</bdi></code>
                              <span>{item.type_key}</span>
                              <span>v{item.version}</span>
                            </span>
                          </span>
                        </button>

                        <div className="entries-child-actions">
                          <button
                            type="button"
                            className="entries-small-btn"
                            aria-label={`Edit ${title}`}
                            disabled={isRowBusy}
                            onClick={() => navigate(`/entries/${encodeURIComponent(item.id)}/edit`)}
                          >
                            <Pencil /> Edit
                          </button>
                          {rowCanReorder && (
                            <>
                              <button
                                type="button"
                                className="entries-icon-btn"
                                aria-label={`Move ${title} up`}
                                title="Move up"
                                disabled={index === 0 || isRowBusy}
                                onClick={() => void handleReorder(item, -1, index)}
                              >
                                <ArrowUp />
                              </button>
                              <button
                                type="button"
                                className="entries-icon-btn"
                                aria-label={`Move ${title} down`}
                                title="Move down"
                                disabled={index === activeBranch.items.length - 1 || isRowBusy}
                                onClick={() => void handleReorder(item, 1, index)}
                              >
                                <ArrowDown />
                              </button>
                            </>
                          )}
                          {rowCanMove && (
                            <button
                              type="button"
                              className="entries-small-btn"
                              aria-label={`Move ${title}`}
                              disabled={isRowBusy}
                              onClick={e => openMoveDialog(item, e.currentTarget)}
                            >
                              <MoveRight /> Move
                            </button>
                          )}
                          {rowCanDelete && (
                            <button
                              type="button"
                              className="entries-small-btn entries-danger-btn"
                              aria-label={`Archive ${title}`}
                              disabled={isRowBusy}
                              onClick={e => openArchiveDialog(item, e.currentTarget)}
                            >
                              <Archive /> Archive
                            </button>
                          )}
                        </div>
                      </li>
                    })}
                  </ul>

                  {activeBranch.hasMore && (
                    <div className="entries-pagination">
                      <span className="entries-muted">More entries are available in this branch.</span>
                      <div className="entries-pagination-buttons">
                        <button
                          type="button"
                          className="entries-secondary-btn"
                          disabled={activeBranch.loading}
                          onClick={() => void fetchBranch(activeBranchKey, {
                            offset: activeBranch.items.length,
                            append: true,
                          })}
                        >
                          {activeBranch.loading ? <><LoaderCircle className="spin" />Loading…</> : "Load more"}
                        </button>
                      </div>
                    </div>
                  )}
                </>
              )}
            </div>
          </>
        )}
      </section>
    </div>

    {moveTarget && (
      <MoveEntryDialog
        entry={moveTarget}
        candidates={moveCandidates}
        entries={entries}
        policy={policy}
        onCancel={() => setMoveTarget(null)}
        onMoved={(moved, oldParentId, destId) => void handleMoved(moved, oldParentId, destId)}
        onFailure={handleMoveFailure}
      />
    )}

    {archiveTarget && (
      <ArchiveEntryDialog
        entry={archiveTarget}
        busy={archiving}
        onCancel={() => setArchiveTarget(null)}
        onConfirm={() => void handleConfirmArchive()}
      />
    )}
  </div>
}
