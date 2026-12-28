import { useEffect, useRef, useState } from "react"
import { RefreshCw } from "lucide-react"
import type { Identity } from "./api"
import { Heading } from "./components"
import { Editors, principalLabel } from "./editors"
import {
  actions, PolicyError, type Change, type Directory, type Policy, type Powers, type Scope,
} from "./policy"
import "./access.css"

const scopeName = (scope: Scope) => scope.kind === "space" ? "Whole Space" :
  (scope.kind === "entry" ? "Entry " : "Folder ") + scope.id

type Selection = { scope: Scope, principal: string }
type Snapshot = {
  scope: Scope
  targets: Scope[]
  mine: Powers
  directory?: Directory
  effective: Powers
  principal: string
}

async function readAccess(policy: Policy, actor: string, selection: Selection, signal: AbortSignal): Promise<Snapshot> {
  const { scope } = selection
  const mine = await policy.capabilities(scope, actor, signal)
  const entries = await policy.targets("entry", signal)
  const folders = await policy.targets("folder", signal)
  const directory = mine.actions.includes("admin") ? await policy.directory(scope, signal) : undefined
  const principal = directory?.principals.some(person => person.id === selection.principal)
    ? selection.principal : actor
  const effective = principal === actor ? mine : await policy.capabilities(scope, principal, signal)
  return { scope, targets: [...entries, ...folders], mine, directory, effective, principal }
}

function ScopePicker({ space, scope, targets, choose }: {
  space: Scope, scope: Scope, targets: Scope[], choose: (scope: Scope) => void
}) {
  const options = [space, ...targets]
  const current = options.findIndex(item => item.kind === scope.kind && item.id === scope.id)
  return <section>
    <h2>Scope</h2>
    <label>Whole Space or administered subtree
      <select value={current} onChange={event => choose(options[Number(event.target.value)])}>
        {current === -1 && <option value="-1" disabled>{scopeName(scope)}</option>}
        {options.map((item, index) => <option key={scopeName(item)} value={index}>{scopeName(item)}</option>)}
      </select>
    </label>
    <p>Grants include all descendants. A Space grant covers every applicable target.</p>
    <details>
      <summary>Check a known Entry or folder ID</summary>
      <form onSubmit={event => {
        event.preventDefault()
        const data = new FormData(event.currentTarget)
        choose({ kind: data.get("kind") === "entry" ? "entry" : "folder", id: String(data.get("target")).trim() })
      }}>
        <label>Target type<select name="kind"><option value="entry">Entry</option><option value="folder">Folder</option></select></label>
        <label>Target ID<input name="target" required pattern=".*\S.*" autoComplete="off" /></label>
        <button className="action">Check access</button>
      </form>
    </details>
  </section>
}

function PermissionList({ title, items }: { title: string, items: Powers["actions"] }) {
  if (!items.length) return null
  return <>
    <h3>{title}</h3>
    <ul className="powers" aria-label={title}>
      {items.map(action => <li key={action}>{actions[action]}</li>)}
    </ul>
  </>
}

function Effective({ snapshot, principal, inspect, busy }: {
  snapshot: Snapshot
  principal: string
  inspect: (id: string) => void
  busy: boolean
}) {
  const { directory, effective, scope } = snapshot
  const local = effective.actions.filter(action => !effective.inherited.includes(action))
  return <section>
    <h2>Effective access</h2>
    {directory ? <label>Inspect permissions for
      <select value={principal} onChange={event => inspect(event.target.value)}>
        {directory.principals.map(person =>
          <option key={person.id} value={person.id}>{principalLabel(person)}</option>)}
      </select>
    </label> : <p>You can check your own access here. Administration requires an admin grant at this scope or above.</p>}
    {busy ? <p>Loading permissions…</p> : <>
      {!effective.actions.length && <p>No effective permissions here. Check the target ID or ask an administrator for access.</p>}
      <PermissionList title="From this scope only" items={local} />
      <PermissionList title="Inherited" items={effective.inherited} />
      {scope.kind === "entry" && <p>{effective.can_edit ? "Can edit this Entry." : "Cannot edit this Entry."}</p>}
      <p>Direct and group grants combine. Inherited actions come from the Space or a parent and
        may remain after a local grant is revoked.</p>
    </>}
  </section>
}

function problem(error: unknown) {
  return error instanceof PolicyError ? error.message :
    "Connection interrupted. Refresh access to verify the current state before retrying."
}

export function Access({ user, policy }: { user: Identity, policy: Policy }) {
  const space: Scope = { kind: "space", id: user.space_id }
  const actor = user.principal_id
  const [selection, select] = useState<Selection>({ scope: space, principal: actor })
  const [snapshot, setSnapshot] = useState<Snapshot>()
  const [saving, setSaving] = useState(false)
  const [busy, setBusy] = useState(true)
  const [error, setError] = useState("")
  const [notice, setNotice] = useState("")
  const pending = useRef<AbortController | null>(null)
  const feedback = useRef<HTMLDivElement>(null)

  useEffect(() => {
    const request = new AbortController()
    pending.current = request
    readAccess(policy, actor, selection, request.signal).then(result => {
      if (request.signal.aborted) return
      setSnapshot(result)
      setBusy(false)
    }).catch(error => {
      if (request.signal.aborted) return
      setSnapshot(undefined)
      setNotice("")
      setError(problem(error))
      setBusy(false)
    })
    return () => request.abort()
  }, [policy, actor, selection])

  useEffect(() => {
    if (!busy && (notice || error)) feedback.current?.focus()
  }, [busy, notice, error])

  function load(next: Selection, message = "", failure = "") {
    setSaving(false)
    setError(failure)
    setNotice(message)
    setBusy(true)
    select(next)
  }

  async function save(change: Change, add: boolean) {
    const signal = pending.current?.signal
    if (!snapshot?.directory || !signal || busy) return
    setSaving(true)
    setBusy(true)
    setNotice("")
    setError("")
    try {
      await policy.change(selection.scope, snapshot.directory.version, change, add, signal)
      if (!signal.aborted) load({ ...selection }, "Access updated.")
    } catch (error) {
      // Drop the old directory even on a failed write. Authority may have changed.
      if (!signal.aborted) {
        setSnapshot(undefined)
        load({ ...selection }, "", problem(error))
      }
    }
  }

  return <div className="access">
    <div className="line">
      <Heading>Access</Heading>
      <button disabled={busy} onClick={() => load({ ...selection }, "Access refreshed.")}>
        <RefreshCw />Refresh access
      </button>
    </div>
    <div ref={feedback} tabIndex={-1}>
      <div role="status">{busy ? "Checking access…" : notice}</div>
      <div role="alert">{!busy && error}</div>
    </div>
    {snapshot && <fieldset disabled={saving}>
      <legend>Permissions for {scopeName(selection.scope)}</legend>
      <ScopePicker space={space} scope={selection.scope} targets={snapshot.targets}
        choose={scope => load({ scope, principal: actor })} />
      {selection.scope === snapshot.scope && <Effective snapshot={snapshot} busy={busy}
        principal={busy ? selection.principal : snapshot.principal}
        inspect={principal => load({ ...selection, principal })} />}
      {snapshot.directory && !busy && <Editors actor={actor} directory={snapshot.directory} powers={snapshot.mine}
        scope={scopeName(selection.scope)} save={save} />}
    </fieldset>}
  </div>
}
