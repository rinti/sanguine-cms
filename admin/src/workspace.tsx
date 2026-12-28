import { ArrowRight, CircleUserRound, Layers, LayoutDashboard, LogOut, RefreshCw } from "lucide-react"
import { useState } from "react"
import { Link, NavLink, Navigate, Route, Routes } from "react-router"
import type { Identity } from "./api"
import { Action, Brand, Heading, Ribbon } from "./components"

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
      <h2>Space access</h2>
      <p>You can view and refresh your identity. No editorial actions are available in this Space yet.</p>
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

export function Workspace({ user, busy, refresh, logout }: {
  user: Identity
  busy: boolean
  refresh: () => Promise<void>
  logout: () => void
}) {
  return <div className="workspace">
    <a className="skip" href="#content">Skip to content</a>
    <aside>
      <Ribbon />
      <Brand />
      <nav aria-label="Workspace">
        <NavLink to="/" end><LayoutDashboard />Dashboard</NavLink>
        <NavLink to="/identity"><CircleUserRound />My identity</NavLink>
      </nav>
      <button onClick={logout}><LogOut />Sign out</button>
    </aside>
    <div>
      <header><Layers /><div>Space <code>{user.space_id}</code></div></header>
      <main id="content" tabIndex={-1}>
        <Routes>
          <Route index element={<Dashboard user={user} />} />
          <Route path="identity" element={<IdentityPage user={user} busy={busy} refresh={refresh} />} />
          <Route path="*" element={<Navigate to="/" replace />} />
        </Routes>
      </main>
    </div>
  </div>
}
