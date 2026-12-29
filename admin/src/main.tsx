import { useCallback } from "react"
import { createRoot } from "react-dom/client"
import { createBrowserRouter, RouterProvider, useLocation, useNavigate } from "react-router"
import "@fontsource-variable/dm-sans"
import "./style.css"
import { useSession } from "./session"
import { SignIn } from "./sign-in"
import { Workspace } from "./workspace"

function Admin() {
  const navigate = useNavigate()
  const location = useLocation()
  const scrubUrl = useCallback(() => {
    const nextPath = location.pathname.startsWith("/entries/") ? "/entries" : location.pathname
    if (nextPath !== location.pathname || location.search || location.hash) {
      navigate(nextPath, { replace: true, state: { bypassUnsavedGuard: true } })
    }
  }, [location.pathname, location.search, location.hash, navigate])
  const { session, switching, busy, message, verify, end } = useSession(scrubUrl)
  if (!session) return <SignIn switching={switching} busy={busy} message={message} verify={verify} />
  return <Workspace
    user={session.identity}
    policy={session.policy}
    media={session.media}
    entries={session.entries}
    schemas={session.schemas}
    busy={busy}
    refresh={() => verify()}
    logout={switchSpace => {
      end("", switchSpace)
      navigate("/", { replace: true, state: { bypassUnsavedGuard: true } })
    }}
  />
}

function start() {
  const router = createBrowserRouter(
    [{ path: "*", Component: Admin }],
    { basename: "/admin" },
  )
  const root = createRoot(document.getElementById("root")!)
  root.render(<RouterProvider router={router} />)
  // Drop the credential, private UI and unsent form data before a history snapshot.
  window.addEventListener("pagehide", () => root.unmount(), { once: true })
}

window.addEventListener("pageshow", event => {
  if (event.persisted) start()
})
start()
