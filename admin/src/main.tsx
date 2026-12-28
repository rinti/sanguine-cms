import { createRoot } from "react-dom/client"
import { BrowserRouter, useNavigate } from "react-router"
import "@fontsource-variable/dm-sans"
import "./style.css"
import { useSession } from "./session"
import { SignIn } from "./sign-in"
import { Workspace } from "./workspace"

function Admin() {
  const { identity, busy, message, verify, end } = useSession()
  const navigate = useNavigate()
  if (!identity) return <SignIn busy={busy} message={message} verify={verify} />
  return <Workspace user={identity} busy={busy} refresh={() => verify()} logout={() => {
    end()
    navigate("/", { replace: true })
  }} />
}

function start() {
  const root = createRoot(document.getElementById("root")!)
  root.render(<BrowserRouter basename="/admin"><Admin /></BrowserRouter>)
  // Drop the credential, private UI and unsent form data before a history snapshot.
  window.addEventListener("pagehide", () => root.unmount(), { once: true })
}

window.addEventListener("pageshow", event => {
  if (event.persisted) start()
})
start()
