import { useCallback, useEffect, useRef, useState } from "react"
import { currentIdentity, SignInError, type Identity } from "./api"

const expired = "Your session expired. Sign in with a new personal credential."

export function useSession() {
  const credential = useRef("")
  const pending = useRef<AbortController | null>(null)
  const [identity, setIdentity] = useState<Identity | null>(null)
  const [message, setMessage] = useState("")
  const [busy, setBusy] = useState(false)

  const clear = useCallback(() => {
    pending.current?.abort()
    pending.current = null
    credential.current = ""
  }, [])

  const end = useCallback((reason = "") => {
    clear()
    setIdentity(null)
    setBusy(false)
    setMessage(reason)
  }, [clear])

  useEffect(() => clear, [clear])

  const expiry = identity?.expires_ms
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
      setIdentity(user)
      pending.current = null
      setBusy(false)
    } catch (error) {
      if (!request.signal.aborted) {
        end(error instanceof SignInError ? error.message :
          "Could not verify your identity. Check the API connection and sign in again.")
      }
    }
  }

  return { identity, busy, message, verify, end }
}
