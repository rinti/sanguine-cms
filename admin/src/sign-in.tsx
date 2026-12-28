import { ArrowRight, ChevronDown, KeyRound, LockKeyhole } from "lucide-react"
import { useEffect, useRef } from "react"
import { Action, Brand, Heading, Ribbon } from "./components"

export function SignIn({ switching, busy, message, verify }: {
  switching: boolean
  busy: boolean
  message: string
  verify: (token: string) => void
}) {
  const field = useRef<HTMLInputElement>(null)
  useEffect(() => {
    if (message) field.current?.focus()
  }, [message])

  return <main className="login">
    <div className="cover">
      <Ribbon />
      <Brand />
    </div>
    <div className="login-body">
      <form autoComplete="off" onSubmit={event => {
        event.preventDefault()
        const input = field.current!
        const token = input.value.trim()
        input.value = ""
        verify(token)
      }}>
        <Heading>Sign in</Heading>
        <p>{switching ? "Enter the personal credential for the Space you want to open." :
          "Access your Sanguine workspace."}</p>
        <label htmlFor="credential">Personal credential</label>
        <div className="field">
          <KeyRound />
          <input ref={field} id="credential" type="password" required autoComplete="off"
            placeholder="Paste your credential" disabled={busy} aria-describedby="hint error" />
        </div>
        <div role="alert" id="error">{message}</div>
        <Action busy={busy} loading="Signing in…">Sign in <ArrowRight /></Action>
        <p id="hint"><LockKeyhole />Your credential stays in memory for this session. Reloading or leaving the page signs you out.</p>
        <details>
          <summary>Need a credential? <ChevronDown /></summary>
          <p>Ask your administrator to issue a personal credential for your Space. Paste only the token, without the Bearer prefix.</p>
        </details>
      </form>
    </div>
  </main>
}
