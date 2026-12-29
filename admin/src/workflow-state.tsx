import { ChevronDown } from "lucide-react"
import { useCallback, useEffect, useRef, useState, type ReactNode } from "react"
import { EntriesError } from "./entries-api"
import { pageSize } from "./workflow-api"

function message(error: unknown) {
  if (!(error instanceof EntriesError)) return "Connection lost. Refresh to check the latest state before retrying."
  if (error.status === 409) return "Conflict. Refresh and check the current state before retrying."
  if (error.status === 404) return "Record unavailable. Refresh and check your access."
  return error.message
}

// Each panel owns one operation at a time. Discard results after navigation,
// session teardown or a replacement request, even during JSON decoding.
export function useOperation() {
  const request = useRef<AbortController | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState("")
  useEffect(() => () => request.current?.abort(), [])
  const run = useCallback(async <T,>(load: (signal: AbortSignal) => Promise<T>, apply: (data: T) => void) => {
    request.current?.abort()
    const controller = new AbortController()
    request.current = controller
    setBusy(true)
    setError("")
    try {
      const data = await load(controller.signal)
      if (!controller.signal.aborted) apply(data)
    } catch (e) {
      if (!controller.signal.aborted) setError(message(e))
    } finally {
      if (request.current === controller) setBusy(false)
    }
  }, [])
  return { busy, error, setError, run }
}

export function useRows<T extends { id: string }>(load: (offset: number, signal: AbortSignal) => Promise<T[]>) {
  const [rows, setRows] = useState<T[]>()
  const [more, setMore] = useState(false)
  const operation = useOperation()
  const { run } = operation
  const refresh = useCallback(() => {
    setRows(undefined)
    setMore(false)
    run(signal => load(0, signal), page => {
      setRows(page)
      setMore(page.length === pageSize)
    })
  }, [load, run])
  useEffect(refresh, [refresh])
  function append() {
    if (!rows) return
    run(signal => load(rows.length, signal), page => {
      if (page.some(item => rows.some(row => row.id === item.id))) {
        operation.setError("The list changed. Refresh to see the latest records.")
        return
      }
      setRows([...rows, ...page])
      setMore(page.length === pageSize)
    })
  }
  return { ...operation, rows, setRows, refresh, more, append }
}

export function Feedback({ busy, error }: { busy: boolean, error: string }) {
  if (busy) return <p role="status">Updating…</p>
  if (error) return <div className="entries-alert" role="alert">{error}</div>
  return null
}

// Defer private lists until requested. Keep in-progress comments and dates
// mounted when the user collapses a panel to check the draft.
export function WorkflowPanel({ title, children }: { title: string, children: ReactNode }) {
  const [opened, setOpened] = useState(false)
  return <details className="workflow-panel" onToggle={event => {
    if (event.currentTarget.open) setOpened(true)
  }}>
    <summary>{title} <ChevronDown /></summary>
    {opened && children}
  </details>
}
