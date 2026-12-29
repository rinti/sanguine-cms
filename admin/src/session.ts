import { useCallback, useEffect, useRef, useState } from "react"
import { currentIdentity, SignInError, type Identity } from "./api"
import { entriesClient, type EntriesClient } from "./entries-api"
import { mediaClient, type MediaClient } from "./media-api"
import { policyClient, type Policy } from "./policy"
import { schemasClient, type SchemasClient } from "./schemas-api"

const expired = "Your session expired. Sign in with a new personal credential."

export function useSession(onTeardown?: () => void) {
  const credential = useRef("")
  const teardown = useRef(onTeardown)
  teardown.current = onTeardown
  const pending = useRef<AbortController | null>(null)
  const active = useRef<AbortController | null>(null)
  const [session, setSession] = useState<{
    identity: Identity
    policy: Policy
    media: MediaClient
    entries: EntriesClient
    schemas: SchemasClient
  } | null>(null)
  const [switching, setSwitching] = useState(false)
  const [message, setMessage] = useState("")
  const [busy, setBusy] = useState(false)

  const clear = useCallback(() => {
    pending.current?.abort()
    pending.current = null
    active.current?.abort()
    active.current = null
    credential.current = ""
  }, [])

  const end = useCallback((reason = "", switchSpace = false) => {
    const hadSession = credential.current.length > 0
    setSwitching(switchSpace)
    clear()
    setSession(null)
    setBusy(false)
    setMessage(reason)
    if (hadSession) teardown.current?.()
  }, [clear])

  useEffect(() => clear, [clear])

  const expiry = session?.identity.expires_ms
  useEffect(() => {
    if (!expiry) return
    let timer: number
    const check = () => {
      window.clearTimeout(timer)
      const remaining = expiry - Date.now()
      if (remaining <= 0) end(expired)
      // A year-long credential exceeds the browser's signed 32-bit timer limit.
      else timer = window.setTimeout(check, Math.min(remaining, 2_147_483_647))
    }
    check()
    document.addEventListener("visibilitychange", check)
    window.addEventListener("focus", check)
    return () => {
      window.clearTimeout(timer)
      document.removeEventListener("visibilitychange", check)
      window.removeEventListener("focus", check)
    }
  }, [expiry, end])

  async function verify(token = credential.current) {
    if (pending.current) return
    const request = new AbortController()
    pending.current = request
    setMessage("")
    setBusy(true)
    try {
      const user = await currentIdentity(token, request.signal)
      if (request.signal.aborted) return
      if (user.expires_ms <= Date.now()) return end(expired)
      credential.current = token
      active.current?.abort()
      active.current = request
      const onUnauthorized = () => end("Invalid or expired credential. Sign in again.")
      const policy = policyClient(token, request.signal, onUnauthorized)
      const media = mediaClient(token, request.signal, onUnauthorized)
      const entries = entriesClient(token, request.signal, onUnauthorized)
      const schemas = schemasClient(token, request.signal, onUnauthorized)
      setSession({ identity: user, policy, media, entries, schemas })
      pending.current = null
      setBusy(false)
    } catch (error) {
      if (!request.signal.aborted) {
        end(error instanceof SignInError ? error.message :
          "Could not verify your identity. Check the API connection and sign in again.")
      }
    }
  }

  return { session, switching, busy, message, verify, end }
}
