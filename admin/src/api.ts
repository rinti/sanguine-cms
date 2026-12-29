export interface Identity {
  kind: "user"
  name: string
  principal_id: string
  space_id: string
  scope: "identity" | "manage"
  expires_ms: number
}

export class SignInError extends Error {}

export async function currentIdentity(token: string, signal: AbortSignal): Promise<Identity> {
  if (!/^[!-~]+$/.test(token)) {
    throw new SignInError("Paste only the token from your personal credential.")
  }
  const response = await managementRequest(token, signal, "me")
  switch (response.status) {
    case 401:
      throw new SignInError("Invalid or expired credential. Try a new personal credential.")
    case 403:
      throw new SignInError("Access denied. Ask your administrator for access to this Space.")
    case 429:
      throw new SignInError("Too many attempts. Wait five seconds before trying again.")
  }
  if (!response.ok) throw new Error()

  const data = await response.json()
  if (data?.kind === "service") {
    throw new SignInError("Service credentials cannot sign in. Use your personal credential.")
  }
  if (
    data?.kind !== "user" ||
    ![data.name, data.space_id, data.principal_id].every(value => typeof value === "string" && value.length) ||
    !["identity", "manage"].includes(data.scope) ||
    !Number.isSafeInteger(data.expires_ms) ||
    isNaN(new Date(data.expires_ms).getTime())
  ) throw new Error()

  if (data.scope === "manage") {
    const listing = await managementRequest(token, signal, "spaces")
    if (!listing.ok) throw new SignInError("Could not verify Space access. Check your credential and try again.")
    const ids = await listing.json()
    if (!Array.isArray(ids) || ids.length !== 1 || ids[0] !== data.space_id) {
      throw new SignInError("No matching Space. Ask your administrator for a new credential.")
    }
  }

  // Keep only the fields displayed by the admin.
  const { kind, name, space_id, principal_id, scope, expires_ms } = data
  return { kind, name, space_id, principal_id, scope, expires_ms }
}

export function managementRequest(
  token: string,
  signal: AbortSignal,
  path: string,
  body?: object,
  method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE" = body ? "POST" : "GET",
  extraHeaders?: Record<string, string>,
) {
  const headers = new Headers({ Authorization: "Bearer " + token, Accept: "application/json" })
  if (body !== undefined) headers.set("Content-Type", "application/json")
  if (extraHeaders) {
    for (const [name, value] of Object.entries(extraHeaders)) {
      headers.set(name, value)
    }
  }
  return fetch("/v1/manage/" + path, {
    method,
    keepalive: method === "DELETE",
    headers,
    body: body !== undefined ? JSON.stringify(body) : undefined,
    credentials: "omit",
    mode: "same-origin",
    redirect: "error",
    cache: "no-store",
    signal: AbortSignal.any([signal, AbortSignal.timeout(12_000)]),
  })
}
