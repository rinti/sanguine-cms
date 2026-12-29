import { useEffect, useEffectEvent, useRef, useState } from "react"
import { Lock } from "lucide-react"
import { EntriesError, type ActiveLease, type EntriesClient, type LeaseStatus } from "./entries-api"

type LockState =
  | { kind: "checking" | "free" }
  | { kind: "held", lease: ActiveLease }
  | { kind: "blocked", lease: ActiveLease, lost: boolean }
  | { kind: "lost", message: string }

type Controls = {
  retry: (override?: ActiveLease) => void
  canSave: () => boolean
  saveFailed: (error: unknown) => void
}

const connectionError = "Check your connection and retry the lock before saving."
const expired = "The lock expired. Retry the lock before saving."

export function useEditLease(
  entries: EntriesClient,
  id: string | null,
  editable: boolean,
  onVersion: (version: number) => void,
) {
  const [lock, setLock] = useState<LockState | null>(null)
  const controls = useRef<Controls | null>(null)
  const checkVersion = useEffectEvent(onVersion)

  useEffect(() => {
    if (!id) {
      setLock(null)
      return
    }
    const entryId = id
    let disposed = false
    let owned: ActiveLease | null = null
    let generation: string | null = null
    let heartbeat: number
    let deadline: number
    let pending: AbortController | null = null

    function stop() {
      window.clearTimeout(heartbeat)
      window.clearTimeout(deadline)
      pending?.abort()
      pending = null
      owned = null
    }

    function lose(message: string, holder?: ActiveLease) {
      stop()
      setLock(holder
        ? { kind: "blocked", lease: holder, lost: true }
        : { kind: "lost", message })
    }

    function canSave() {
      if (!owned) return false
      if (Date.now() < owned.expires_at_ms) return true
      lose(expired)
      return false
    }

    function schedule(lease: ActiveLease) {
      stop()
      owned = lease
      if (!canSave()) return
      setLock({ kind: "held", lease })
      deadline = window.setTimeout(() => lose(expired), lease.expires_at_ms - Date.now())
      heartbeat = window.setTimeout(renew, 60_000)
    }

    function failure(error: unknown) {
      const holder = error instanceof EntriesError ? error.lease : undefined
      lose(error instanceof EntriesError ? error.message : connectionError, holder?.held_by_me ? undefined : holder)
    }

    async function renew() {
      if (document.hidden || pending || !canSave() || !generation) return
      pending = new AbortController()
      const { signal } = pending
      try {
        const lease = await entries.claimLease(entryId, signal, generation)
        if (signal.aborted || disposed) return
        if (!lease.held_by_me || lease.lease_generation !== generation) return lose(expired)
        schedule(lease)
      } catch (error) {
        if (!signal.aborted && !disposed) failure(error)
      }
    }

    async function acquire(signal: AbortSignal, override?: ActiveLease): Promise<LeaseStatus> {
      if (override) {
        // A confirmation can stay open across expiry or another takeover.
        const current = await entries.getLease(entryId, signal)
        if (disposed || !current.active || current.held_by_me || current.acquired_at_ms !== override.acquired_at_ms ||
            current.holder_name !== override.holder_name) {
          throw new EntriesError(409, "stale_lease", "", "The lock changed. Check again before taking over.")
        }
        return entries.overrideLease(entryId, signal)
      }
      if (!editable) return entries.getLease(entryId, signal)
      try {
        return await entries.claimLease(entryId, signal)
      } catch (error) {
        if (!(error instanceof EntriesError) || !error.lease) throw error
        // An earlier response may have been lost. Only this credential can
        // recover its own generation, and it must renew before editing.
        if (disposed || !error.lease.held_by_me) return error.lease
        return entries.claimLease(entryId, signal, error.lease.lease_generation)
      }
    }

    async function retry(override?: ActiveLease) {
      if (disposed) return
      stop()
      setLock({ kind: "checking" })
      pending = new AbortController()
      const { signal } = pending
      try {
        const lease = await acquire(signal, override)
        if (disposed || (override && !editable && lease.held_by_me)) {
          if ((editable || override) && lease.held_by_me) entries.releaseLease(entryId, lease.lease_generation)
          if (!disposed) setLock({ kind: "free" })
          return
        }
        if (signal.aborted) return
        if (!lease.active || !editable || !lease.held_by_me) {
          setLock(lease.active && !lease.held_by_me
            ? { kind: "blocked", lease, lost: !!generation }
            : { kind: "free" })
          return
        }
        generation = lease.lease_generation
        const latest = await entries.getEntry(entryId, signal)
        if (signal.aborted || disposed) return
        checkVersion(latest.version)
        schedule(lease)
      } catch (error) {
        if (!signal.aborted && !disposed) failure(error)
      } finally {
        if (pending?.signal === signal) pending = null
      }
    }

    function offline() {
      if (owned || pending) lose(connectionError)
    }

    controls.current = {
      retry,
      canSave,
      saveFailed: error => {
        const contended = error instanceof EntriesError && error.code === "lease_held"
        lose(contended ? "Another session took the lock." : connectionError)
        if (contended) {
          // Draft writes omit the holder. Inspect without silently acquiring.
          const request = new AbortController()
          pending = request
          void entries.getLease(entryId, request.signal).then(status => {
            if (!disposed && !request.signal.aborted && status.active && !status.held_by_me) {
              lose("", status)
            }
          }).catch(() => {}).finally(() => {
            if (pending === request) pending = null
          })
        }
      },
    }
    void retry()
    window.addEventListener("offline", offline)
    document.addEventListener("visibilitychange", renew)
    return () => {
      disposed = true
      controls.current = null
      window.removeEventListener("offline", offline)
      document.removeEventListener("visibilitychange", renew)
      // Let an outstanding acquisition finish so its generation can be released.
      if (owned || generation) stop()
      if (generation) entries.releaseLease(entryId, generation)
    }
  }, [entries, id, editable])

  return {
    lock,
    retry: (override?: ActiveLease) => controls.current?.retry(override),
    canSave: () => controls.current?.canSave() ?? false,
    saveFailed: (error: unknown) => controls.current?.saveFailed(error),
  }
}

export function EditLock({ lock, retry, admin, editable }: {
  lock: LockState
  retry: (override?: ActiveLease) => void
  admin: boolean
  editable: boolean
}) {
  const dialog = useRef<HTMLDialogElement>(null)
  if (lock.kind === "free") return null
  if (lock.kind === "checking") return <p role="status">Checking edit lock…</p>
  const holder = lock.kind === "blocked" ? lock.lease : null
  const expiry = "lease" in lock ? new Date(lock.lease.expires_at_ms) : null
  const time = expiry && <time dateTime={expiry.toISOString()}>
    {expiry.toLocaleString(undefined, { dateStyle: "medium", timeStyle: "long" })}
  </time>
  if (lock.kind === "held") return <p className="entries-muted" role="status">You hold the edit lock until {time}.</p>

  return <div className="entry-form-readonly-banner edit-lock">
    <p role="alert">
      <Lock aria-hidden="true" /> <strong>
        {lock.kind === "lost" || (lock.kind === "blocked" && lock.lost) ? "Lock lost. " : ""}Read-only.
      </strong>{" "}
      {holder && <><bdi>{holder.holder_name}</bdi> holds the edit lock until {time}.</>}
      {lock.kind === "lost" && lock.message}
      {editable && " Any unsaved changes remain in this tab."}
    </p>
    <div className="entry-form-conflict-actions">
      <button type="button" className="entries-secondary-btn" onClick={() => retry()}>Retry lock</button>
      {admin && holder && <>
        <button type="button" className="action" onClick={() => dialog.current?.showModal()}>Take over lock</button>
        <dialog ref={dialog} className="entries-dialog" aria-labelledby="takeover-title" aria-describedby="takeover-impact">
          <h2 id="takeover-title">Take over lock?</h2>
          <p id="takeover-impact">End the lock held by <bdi>{holder.holder_name}</bdi> before {time}.
            {" "}{editable ? "You will hold the new lock." : "This clears the lock without granting you edit access."}
            {" "}Their unsaved changes will stay in their tab. This action is recorded.</p>
          <div className="entries-dialog-actions">
            <button type="button" className="entries-secondary-btn" onClick={() => dialog.current?.close()}>Cancel</button>
            <button type="button" className="action" onClick={() => {
              dialog.current?.close()
              retry(holder)
            }}>Confirm takeover</button>
          </div>
        </dialog>
      </>}
    </div>
  </div>
}
