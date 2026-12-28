import { useEffect, useRef, useState } from "react"
import { actions, type Change, type Directory, type Powers, type Principal } from "./policy"

export const principalLabel = (person: Principal) =>
  `${person.name} · ${person.disabled ? "disabled " : ""}${person.kind} · ${person.id}`

type Edit = (change: Change, add: boolean) => void
type Removal = { change: Change, question: string }

function Confirm({ removal, scope, cancel, save }: {
  removal: Removal, scope: string, cancel: () => void, save: Edit
}) {
  const ref = useRef<HTMLDialogElement>(null)
  useEffect(() => {
    const dialog = ref.current!
    dialog.showModal()
    return () => dialog.close()
  }, [])
  function dismiss() {
    ref.current?.close()
    cancel()
  }

  return <dialog ref={ref} aria-labelledby="confirm-title" aria-describedby="confirm-detail" onCancel={cancel}>
    <h2 id="confirm-title">Confirm removal</h2>
    <p id="confirm-detail">{removal.question} This affects {scope} and its descendants.</p>
    <div className="line">
      <button onClick={dismiss}>Cancel</button>
      <button className="action" onClick={() => {
        dismiss()
        save(removal.change, false)
      }}>Confirm removal</button>
    </div>
  </dialog>
}

export function Editors({ actor, directory, scope, powers, save }: {
  actor: string, directory: Directory, scope: string, powers: Powers, save: Edit
}) {
  const { groups, principals, grants, members } = directory
  const [removal, ask] = useState<Removal>()
  const people = principals.filter(person => !person.disabled && person.id !== actor)
  const names = new Map(principals.map(person => [person.id, principalLabel(person)]))
  const ownGroups = new Set(members.filter(member => member.principal_id === actor).map(member => member.group_id))
  const recipients = [
    ...people.map(person => ({ subject: "principal" as const, id: person.id, label: principalLabel(person) })),
    ...groups.filter(group => !ownGroups.has(group.id))
      .map(group => ({ subject: "group" as const, id: group.id, label: "Group · " + group.name })),
  ]

  return <>
    <section>
      <div className="line"><h2>Groups</h2><code>{scope}</code></div>
      <p>Groups belong to this exact scope. You need every permission a group holds to change its membership.</p>
      <form onSubmit={event => {
        event.preventDefault()
        const form = event.currentTarget
        save({ route: "groups", value: String(new FormData(form).get("name")).trim() }, true)
        form.reset()
      }}>
        <label>Group name<input required name="name" autoComplete="off" maxLength={128} pattern=".*\S.*" /></label>
        <button className="action">Create group</button>
      </form>
      {!groups.length && <p>No groups at this scope.</p>}
      {groups.map(group => {
        const roster = members.filter(member => member.group_id === group.id)
        const rights = grants.filter(grant => grant.subject === "group" && grant.id === group.id)
        const allowed = rights.every(grant => powers.actions.includes(grant.action))
        const candidates = people.filter(person => !roster.some(member => member.principal_id === person.id))
        return <article key={group.id} aria-label={group.name}>
          <div className="line">
            <h3><bdi>{group.name}</bdi></h3>
            {!roster.length && !rights.length && <button onClick={() => ask({
              question: "Delete group “" + group.name + "”?", change: { route: "groups", value: group.id },
            })}>Delete group</button>}
          </div>
          {rights.length > 0 && <p>Group grants · {rights.map(grant => actions[grant.action]).join(", ")}</p>}
          {roster.length ? <ul>{roster.map(member => <li className="line" key={member.principal_id}>
            <bdi>{names.get(member.principal_id)}</bdi>
            {allowed && <button onClick={() => ask({
              question: "Remove " + names.get(member.principal_id) + " from “" + group.name + "”?",
              change: { route: "members", value: member },
            })}>Remove member</button>}
          </li>)}</ul> : <p>No members.</p>}
          {!allowed ? <p>Ask an administrator with all these grants to manage members.</p> :
            candidates.length ? <form onSubmit={event => {
              event.preventDefault()
              const principal_id = String(new FormData(event.currentTarget).get("person"))
              save({ route: "members", value: { group_id: group.id, principal_id } }, true)
              event.currentTarget.reset()
            }}>
              <label>New member<select name="person" required defaultValue="">
                <option disabled value="">Choose an account</option>
                {candidates.map(person => <option value={person.id} key={person.id}>{principalLabel(person)}</option>)}
              </select></label>
              <button className="action">Add member</button>
            </form> : <p>No other active accounts to add.</p>}
        </article>
      })}
    </section>
    <section>
      <div className="line"><h2>Grants</h2><code>{scope}</code></div>
      <p>Only grants made here are listed. You can delegate actions you hold to other accounts
        and groups you don’t belong to. Space administration includes every action.</p>
      {recipients.length ? <form onSubmit={event => {
        event.preventDefault()
        const form = event.currentTarget
        const data = new FormData(form)
        const recipient = recipients.find(item => item.subject + item.id === data.get("recipient"))
        const action = powers.actions.find(item => item === data.get("action"))
        if (!recipient || !action) return
        save({ route: "grants", value: { subject: recipient.subject, id: recipient.id, action } }, true)
        form.reset()
      }}>
        <label>Recipient<select name="recipient" required defaultValue="">
          <option value="" disabled>Choose an account or group</option>
          {recipients.map(({ subject, id, label }) =>
            <option key={subject + id} value={subject + id}>{label}</option>)}
        </select></label>
        <label>Permission<select name="action" required defaultValue="">
          <option disabled value="">Choose an action</option>
          {powers.actions.map(action => <option key={action} value={action}>{actions[action]}</option>)}
        </select></label>
        <button className="action">Grant access</button>
      </form> : <p>Create a group or provision another account to grant access.</p>}
      {grants.length ? <ul>{grants.map(grant => {
        const label = grant.subject === "group" ? "Group · " + groups.find(group => group.id === grant.id)?.name :
          names.get(grant.id)
        return <li className="line" key={JSON.stringify(grant)}>
          <div><strong>{actions[grant.action]}</strong><br /><bdi>{label}</bdi></div>
          {powers.actions.includes(grant.action) ? <button onClick={() => ask({
            question: "Revoke “" + actions[grant.action] + "” from " + label + "?",
            change: { route: "grants", value: grant },
          })}>Revoke</button> : <p>Outside your permissions</p>}
        </li>
      })}</ul> : <p>No grants at this scope.</p>}
    </section>
    {removal && <Confirm removal={removal} scope={scope} cancel={() => ask(undefined)} save={save} />}
  </>
}
