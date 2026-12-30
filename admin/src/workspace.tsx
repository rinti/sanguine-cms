import { Audit } from "./audit"
import { Reviews } from "./reviews"
import { Feedback, useOperation } from "./workflow-state"
import "./workflow.css"
import { ClipboardCheck, ScrollText, ArrowRight, CircleUserRound, FolderTree, Images, Layers, LayoutDashboard, LogOut, RefreshCw, ShieldCheck, ArrowLeftRight } from "lucide-react"
import { useEffect, useState } from "react"
import { Link, NavLink, Navigate, Route, Routes } from "react-router"
import { Access } from "./access"
import type { Identity } from "./api"
import { Action, Brand, Heading, Ribbon } from "./components"
import { EntriesExplorer } from "./entries"
import type { EntriesClient } from "./entries-api"
import { EntryFormPage } from "./entry-form"
import { RevisionHistory } from "./revision-history"
import { Media } from "./media"
import { MediaContext } from "./media-preview"
import type { MediaClient } from "./media-api"
import type { Policy } from "./policy"
import type { SchemasClient } from "./schemas-api"

function SessionDetails({ user }: { user: Identity }) {
  const expires = new Date(user.expires_ms)
  return <dl>
    <div><dt>Credential scope</dt><dd>{user.scope}</dd></div>
    <div><dt>Session expires</dt><dd>
      <time dateTime={expires.toISOString()}>{expires.toLocaleString(undefined, {
        dateStyle: "medium", timeStyle: "long",
      })}</time>
    </dd></div>
  </dl>
}

function Dashboard({ user }: { user: Identity }) {
  return <>
    <Heading>Dashboard</Heading>
    <section>
      <h2>Signed in as <bdi>{user.name}</bdi></h2>
      <SessionDetails user={user} />
      <Link to="/identity">View my identity <ArrowRight /></Link>
    </section>
    <section>
      <h2>Content</h2>
      {user.scope === "manage" ? <>
        <p>Navigate the Entry tree, create and edit schema-driven drafts, reorder siblings, move branches, and archive unused drafts.</p>
        <Link to="/entries">Open content <ArrowRight /></Link>
      </> : <p>Use a personal manage credential to browse or organize Entries.</p>}
    </section>
    <section>
      <h2>Media library</h2>
      {user.scope === "manage" ? <>
        <p>Browse authorized folders, upload private images and PDFs, and manage asset metadata.</p>
        <Link to="/media">Open media <ArrowRight /></Link>
      </> : <p>Use a personal manage credential to browse or upload private media.</p>}
    </section>
    <section>
      <h2>Space access</h2>
      {user.scope === "manage" ? <>
        <p>Check your permissions or manage access where you administer a Space, Entry or folder.</p>
        <Link to="/access">View access <ArrowRight /></Link>
      </> : <p>You can view and refresh your identity. Use a personal manage credential to check permissions.</p>}
    </section>
  </>
}

function IdentityPage({ user, busy, refresh }: {
  user: Identity
  busy: boolean
  refresh: () => Promise<void>
}) {
  const [refreshed, setRefreshed] = useState(false)
  return <>
    <Heading>My identity</Heading>
    <section>
      <h2><bdi>{user.name}</bdi></h2>
      <dl>
        <div><dt>Principal ID</dt><dd><code>{user.principal_id}</code></dd></div>
        <div><dt>Space ID</dt><dd><code>{user.space_id}</code></dd></div>
      </dl>
      <SessionDetails user={user} />
      <Action busy={busy} loading="Refreshing…" onClick={async () => {
        setRefreshed(false)
        await refresh()
        setRefreshed(true)
      }}><RefreshCw />Refresh identity</Action>
      <span role="status">{refreshed && "Identity refreshed."}</span>
    </section>
  </>
}

function ManageCredentialRequired({ title, detail }: { title: string, detail: string }) {
  return <>
    <Heading>{title}</Heading>
    <section>
      <h2>Manage credential required</h2>
      <p>{detail}</p>
    </section>
  </>
}

export function Workspace({ user, policy, media, entries, schemas, busy, refresh, logout }: {
  policy: Policy
  media: MediaClient
  entries: EntriesClient
  schemas: SchemasClient
  user: Identity
  busy: boolean
  refresh: () => Promise<void>
  logout: (switching?: boolean) => void
}) {
  const sessionKey = `${user.space_id}:${user.principal_id}`
  const [actions, setActions] = useState<string[]>()
  const { run, busy: checking, error } = useOperation()
  const api = entries.workflow
  useEffect(() => {
    setActions(undefined)
    if (user.scope === "manage") run(api.actions, setActions)
  }, [api, user.scope, run])
  const reviews = actions?.includes("review")
  const audit = actions?.includes("audit")
  function denied(title: string, action: string) {
    if (user.scope !== "manage") return <ManageCredentialRequired title={title}
      detail="Sign in with a personal manage credential to check access." />
    return <>
      <Heading>{title}</Heading>
      <section>
        <Feedback busy={checking} error={error} />
        {actions && !checking && <p role="alert">Access denied. Ask for {action} permission in this Space.</p>}
        <button disabled={checking} onClick={() => run(api.actions, setActions)}>Check access again</button>
      </section>
    </>
  }
  return <div className="workspace">
    <a className="skip" href="#content">Skip to content</a>
    <aside>
      <Ribbon />
      <Brand />
      <nav aria-label="Workspace">
        <NavLink to="/" end><LayoutDashboard />Dashboard</NavLink>
        <NavLink to="/identity"><CircleUserRound />My identity</NavLink>
        {user.scope === "manage" && <NavLink to="/entries"><FolderTree />Content</NavLink>}
        {reviews && <NavLink to="/reviews"><ClipboardCheck />Reviews</NavLink>}
        {audit && <NavLink to="/audit"><ScrollText />Audit</NavLink>}
        {user.scope === "manage" && <NavLink to="/media"><Images />Media</NavLink>}
        {user.scope === "manage" && <NavLink to="/access"><ShieldCheck />Access</NavLink>}
      </nav>
      <button onClick={() => logout()}><LogOut />Sign out</button>
    </aside>
    <div>
      <header><Layers /><div>Space <code>{user.space_id}</code></div>
        <button onClick={() => logout(true)}><ArrowLeftRight />Switch Space</button>
      </header>
      <main id="content" tabIndex={-1}>
        {error && <div role="alert" className="entries-alert">Could not check Reviews and Audit access.
          <button disabled={checking} onClick={() => run(api.actions, setActions)}>Retry access</button>
        </div>}
        <MediaContext value={media}><Routes>
          <Route path="reviews" element={reviews
            ? <Reviews key={sessionKey} api={api} principal={user.principal_id} /> : denied("Reviews", "Review")} />
          <Route path="audit" element={audit
            ? <Audit key={sessionKey} api={api} /> : denied("Audit", "Audit")} />
          <Route index element={<Dashboard user={user} />} />
          <Route path="identity" element={<IdentityPage user={user} busy={busy} refresh={refresh} />} />
          <Route path="entries/new" element={user.scope === "manage"
            ? <EntryFormPage key={`new:${sessionKey}`} mode="create" user={user} entries={entries} schemas={schemas} policy={policy} />
            : <ManageCredentialRequired title="Content" detail="Sign out and use a personal manage credential to create or edit Entries." />} />
          <Route path="entries/:id/edit" element={user.scope === "manage"
            ? <EntryFormPage key={`edit:${sessionKey}`} mode="edit" user={user} entries={entries} schemas={schemas} policy={policy} />
            : <ManageCredentialRequired title="Content" detail="Sign out and use a personal manage credential to create or edit Entries." />} />
          <Route path="entries/:id/history" element={user.scope === "manage"
            ? <RevisionHistory key={sessionKey} principal={user.principal_id} entries={entries} policy={policy} />
            : <ManageCredentialRequired title="Content" detail="Sign out and use a personal manage credential to view history." />} />
          <Route path="entries" element={user.scope === "manage"
            ? <EntriesExplorer key={sessionKey} user={user} entries={entries} policy={policy} />
            : <ManageCredentialRequired title="Content" detail="Sign out and use a personal manage credential to browse or organize Entries." />}>
            <Route path=":id" element={null} />
          </Route>
          <Route path="media" element={user.scope === "manage"
            ? <Media key={sessionKey} user={user} entries={entries} policy={policy} />
            : <ManageCredentialRequired title="Media" detail="Sign out and use a personal manage credential to browse or upload media." />} />
          <Route path="access" element={user.scope === "manage"
            ? <Access key={sessionKey} user={user} policy={policy} />
            : <ManageCredentialRequired title="Access" detail="Sign out and use a personal manage credential to check permissions." />} />
          <Route path="*" element={<Navigate to="/" replace />} />
        </Routes></MediaContext>
      </main>
    </div>
  </div>
}
