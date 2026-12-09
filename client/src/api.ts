// Calls to the app's own API. Keys are only ever sent, never received: the API returns a hint.

export interface Me {
  id: string
  email: string
  provider: 'google' | 'github'
  activatedAt: string | null
}

export interface KeyInfo {
  hint: string
  validatedAt: string
}

export type KeyResult = { ok: true; key: KeyInfo } | { ok: false; message: string }

async function problemTitle(res: Response, fallback: string): Promise<string> {
  try {
    const body = (await res.json()) as { title?: unknown }
    return typeof body.title === 'string' ? body.title : fallback
  } catch {
    return fallback
  }
}

/** The signed-in user, or null for an anonymous visitor. */
export async function getMe(): Promise<Me | null> {
  const res = await fetch('/api/me', { credentials: 'same-origin' })
  return res.ok ? ((await res.json()) as Me) : null
}

export async function signOut(): Promise<void> {
  await fetch('/api/auth/signout', { method: 'POST', credentials: 'same-origin' })
}

/** The saved key's hint, or null if there's no key. */
export async function getKey(accountId: string): Promise<KeyInfo | null> {
  const res = await fetch(`/api/accounts/${encodeURIComponent(accountId)}/api-key`, { credentials: 'same-origin' })
  return res.ok ? ((await res.json()) as KeyInfo) : null
}

export async function saveKey(accountId: string, key: string): Promise<KeyResult> {
  const res = await fetch(`/api/accounts/${encodeURIComponent(accountId)}/api-key`, {
    method: 'PUT',
    credentials: 'same-origin',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ key }),
  })
  if (res.ok) return { ok: true, key: (await res.json()) as KeyInfo }
  if (res.status === 429) return { ok: false, message: 'Too many requests. Wait a minute and try again.' }
  return { ok: false, message: await problemTitle(res, 'Your key could not be saved. Please try again.') }
}

export async function deleteKey(accountId: string): Promise<boolean> {
  const res = await fetch(`/api/accounts/${encodeURIComponent(accountId)}/api-key`, {
    method: 'DELETE',
    credentials: 'same-origin',
  })
  return res.ok
}
