import { useEffect, useLayoutEffect, useRef, useState } from "react"
import { ChevronDown, ChevronUp, ExternalLink, Eye } from "lucide-react"
import {
  EntriesError, type EntriesClient, type EntryDetail, type PreviewDestination, type PreviewGrant,
} from "./entries-api"
import type { FormSnapshot } from "./form-state"

type Handoff = PreviewGrant & { destination: PreviewDestination, label: string }

function validDestination({ handoff_url: url }: PreviewDestination) {
  if (!/^https?:\/\/[^/]+/.test(url) ||
      /[\\?#\s\x00-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/.test(url) ||
      /%(?:0[0-9a-f]|1[0-9a-f]|7f)/i.test(url)) return false
  try {
    const parsed = new URL(url)
    return !parsed.username && !parsed.password && parsed.port !== "0" &&
      parsed.origin !== location.origin && !url.split("/")[2].includes("@")
  } catch {
    return false
  }
}

// Keep the management request and the external document navigation completely separate.
function postPreview(grant: Handoff, allowed: PreviewDestination[]) {
  const { destination, secret, audience, expires_at_ms } = grant
  if (expires_at_ms <= Date.now() || !validDestination(destination) || audience !== destination.audience ||
      !allowed.some(item => item.audience === audience && item.handoff_url === destination.handoff_url)) {
    return false
  }
  const form = document.createElement("form")
  form.method = "POST"
  form.action = destination.handoff_url
  form.target = "_blank"
  form.rel = "noopener noreferrer"
  const input = document.createElement("input")
  input.type = "hidden"
  input.name = "secret"
  input.value = secret
  form.append(input)
  document.body.append(form)
  try {
    form.submit()
    return true
  } finally {
    form.remove()
    input.value = ""
  }
}

export function Preview({ entry, entries, permitted, saving, changes, onInvalid, onConflict }: {
  entry: EntryDetail
  entries: EntriesClient
  permitted: boolean
  saving: boolean
  changes: FormSnapshot | null
  onInvalid: (error: EntriesError) => void
  onConflict: () => void
}) {
  const [open, setOpen] = useState(false)
  const [destinations, setDestinations] = useState<PreviewDestination[]>([])
  const [audience, setAudience] = useState("")
  const [grants, setGrants] = useState<Handoff[]>([])
  const [now, setNow] = useState(Date.now)
  const [busy, setBusy] = useState("")
  const [status, setStatus] = useState("")
  const [error, setError] = useState("")
  const pending = useRef<AbortController | null>(null)
  const latest = useRef(changes)
  useLayoutEffect(() => { latest.current = changes }, [changes])
  useLayoutEffect(() => () => pending.current?.abort(), [])

  useEffect(() => {
    if (!grants.length) return
    const tick = () => {
      const time = Date.now()
      setNow(time)
      if (grants.some(g => g.expires_at_ms <= time)) {
        setGrants(current => current.filter(g => g.expires_at_ms > time))
        setStatus("Preview expired. Request a new preview to open it again.")
      }
    }
    const timer = window.setInterval(tick, 1000)
    document.addEventListener("visibilitychange", tick)
    return () => {
      window.clearInterval(timer)
      document.removeEventListener("visibilitychange", tick)
    }
  }, [grants])

  const selected = destinations.find(item => item.audience === audience)
  const invalid = "Preview destination is invalid or no longer allowed. Check the frontend configuration."
  const blocked = "If the tab was blocked, allow pop-ups and choose Open preview, or cancel the grant."

  async function run(message: string, action: (signal: AbortSignal) => Promise<void>) {
    if (busy) return
    setBusy(message)
    setError("")
    setStatus("")
    const controller = new AbortController()
    pending.current = controller
    const signal = AbortSignal.any([controller.signal, entries.signal])
    try {
      await action(signal)
    } catch (err) {
      if (signal.aborted) return
      if (err instanceof EntriesError) {
        if (err.code === "unknown_audience") return setError(invalid)
        if (err.status === 413) return setError("Preview is too large. Reduce the draft to 256 KiB or less.")
        if (err.code === "version_conflict" || err.path.startsWith("/candidate/")) {
          if (changes !== latest.current) return setError("The form changed. Preview your latest changes again.")
          if (err.code === "version_conflict") return onConflict()
          return onInvalid(new EntriesError(err.status, err.code, err.path.slice("/candidate".length), err.message))
        }
        setError(err.message)
      } else {
        setError("Could not complete the preview request. Check your connection and try again.")
      }
    } finally {
      if (!signal.aborted) setBusy("")
    }
  }

  async function refreshDestinations(signal: AbortSignal) {
    try {
      const list = await entries.previewDestinations(entry.id, signal)
      signal.throwIfAborted()
      if (!Array.isArray(list) || list.some(item =>
        typeof item?.audience !== "string" || typeof item.handoff_url !== "string")) {
        throw new Error("Invalid destination list")
      }
      setDestinations(list)
      return list
    } catch (error) {
      // A failed refresh must also disable handoff retries using the old list.
      if (!signal.aborted) setDestinations([])
      throw error
    }
  }

  function load() {
    void run("Checking destinations…", async signal => {
      const list = await refreshDestinations(signal)
      setAudience(list[0]?.audience ?? "")
    })
  }

  function send(grant: Handoff, allowed: PreviewDestination[]) {
    setError("")
    setStatus("")
    try {
      if (!postPreview(grant, allowed)) return setError(invalid)
      setStatus("Preview requested in a new tab.")
    } catch {
      setError("The tab could not open.")
    }
  }

  function issue(snapshot: FormSnapshot | null) {
    if (!selected || !validDestination(selected)) return setError(invalid)
    void run("Preparing preview…", async signal => {
      const issued = await entries.issuePreview(entry.id, selected.audience, snapshot ? {
        candidate: {
          base_revision_id: entry.draft_revision_id, expected_version: entry.version,
          title: snapshot.title, slug: snapshot.slug, content: snapshot.content,
        },
      } : { revision_id: entry.draft_revision_id }, signal)
      signal.throwIfAborted()
      if (issued.audience !== selected.audience || !/^[0-9a-f]{64}$/.test(issued.secret) ||
          !Number.isSafeInteger(issued.expires_at_ms)) return setError(invalid)
      const grant = { ...issued, destination: selected, label: snapshot ? "Unsaved changes" : "Saved draft" }
      setGrants(current => [grant, ...current])
      setNow(Date.now())
      // The allowlist may have changed while the editor was open.
      const current = await refreshDestinations(signal)
      signal.throwIfAborted()
      send(grant, current)
    })
  }

  function revoke(grant: Handoff) {
    void run("Revoking preview…", async signal => {
      await entries.revokePreview(entry.id, grant.grant_id, signal)
      signal.throwIfAborted()
      setGrants(current => current.filter(g => g !== grant))
      setStatus("Preview revoked. An already rendered page may remain open.")
    })
  }

  return <>
    <button className="entries-secondary-btn" type="button" aria-expanded={open} aria-controls="preview-options"
      disabled={!!busy} onClick={() => {
        if (!open && permitted) load()
        setOpen(!open)
      }}>
      <Eye aria-hidden="true" /> Preview {open ? <ChevronUp aria-hidden="true" /> : <ChevronDown aria-hidden="true" />}
    </button>
    <div id="preview-options" className="preview-options" hidden={!open}>
      {!permitted ? <p>You need Preview permission on this entry. Contact your Space administrator.</p> : <>
        {destinations.length > 0 && <>
          <div className="preview-actions">
            <label>Frontend
              <select value={audience} disabled={!!busy} onChange={event => {
                setAudience(event.target.value)
                setError("")
              }}>
                {destinations.map(item => <option key={item.audience} value={item.audience}>{item.audience}</option>)}
              </select>
            </label>
            {selected && validDestination(selected) && <code>{selected.handoff_url}</code>}
          </div>
          {(!selected || !validDestination(selected)) && !error && <p role="alert">{invalid}</p>}
          <div className="preview-actions">
            {changes && <button type="button" className="action" disabled={saving || !!busy} onClick={() => issue(changes)}>
              <ExternalLink aria-hidden="true" /> Preview unsaved changes
            </button>}
            <button type="button" className={changes ? "entries-secondary-btn" : "action"}
              disabled={saving || !!busy} onClick={() => issue(null)}>
              <ExternalLink aria-hidden="true" /> Preview saved draft
            </button>
          </div>
        </>}
        {!busy && !destinations.length && !error && <p>No active preview destinations. Ask your administrator to configure a frontend.</p>}
        {(busy || status) && <p role="status">{busy || status}</p>}
        {error && <p role="alert">{error}</p>}
        {!busy && (!destinations.length || error) && <button type="button" onClick={load}>Reload destinations</button>}
        {grants.length > 0 && <p>{blocked} Each grant works once.</p>}
        {grants.map(grant => <div className="preview-actions preview-grant" key={grant.grant_id}>
          <strong>{grant.label} · {grant.audience}</strong>
          <span role="timer">Expires in {Math.max(0, Math.ceil((grant.expires_at_ms - now) / 1000))}s</span>
          <button type="button" className="entries-secondary-btn" disabled={!!busy}
            onClick={() => send(grant, destinations)}>Open preview</button>
          <button type="button" disabled={!!busy} onClick={() => revoke(grant)}>Cancel and revoke preview</button>
        </div>)}
      </>}
    </div>
  </>
}
