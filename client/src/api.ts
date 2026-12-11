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

// ---------------------------------------------------------------- trees

export type TimeMode = 'fixed' | 'adaptive'
export type GenerationMode = 'full' | 'lazy'
export type Model = 'haiku' | 'sonnet' | 'opus'

export interface TreeSettings {
  title: string
  seed: string
  breadth: number
  depth: number
  timeMode: TimeMode
  timeStep?: number
  minJump?: number
  maxJump?: number
  tone: number
  generationMode: GenerationMode
  model: Model
}

export interface TreeNode {
  id: string
  parentId: string | null
  depth: number
  title: string
  summary: string
  timeLabel: string
  timeOffset: number
  divergence: string
  origin: 'generated' | 'edited' | 'custom'
  status: string
  pinned: boolean
  /** Kept through a regeneration above it after an edit; the user can keep it as it is or change it. */
  stale: boolean
  version: number
  sortOrder: number
  /** For status "error": a short message for the user. Otherwise null. */
  error: string | null
}

export interface Tree {
  id: string
  title: string
  breadth: number
  depth: number
  timeMode: TimeMode
  timeStep: number
  minJump: number
  maxJump: number
  tone: number
  generationMode: GenerationMode
  model: Model
  createdAt: string
  updatedAt: string
  nodes: TreeNode[]
}

export interface TreeSummary {
  id: string
  title: string
  createdAt: string
  updatedAt: string
}

export type Result<T> = { ok: true; value: T } | { ok: false; message: string }

/** The user-facing message of a refused request: the cap's own message, or the problem title. */
async function refusal(res: Response, fallback: string): Promise<string> {
  if (res.status === 429) return 'Too many requests. Wait a minute and try again.'
  if (res.status === 404) return 'That tree or node no longer exists.'
  try {
    const body = (await res.json()) as { error?: unknown; title?: unknown }
    if (typeof body.error === 'string') return body.error
    if (typeof body.title === 'string') return body.title
  } catch {
    // not JSON
  }
  return fallback
}

async function send<T>(method: string, url: string, body: unknown, fallback: string): Promise<Result<T>> {
  try {
    const res = await fetch(url, {
      method,
      credentials: 'same-origin',
      ...(body === undefined ? {} : { headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }),
    })
    if (!res.ok) return { ok: false, message: await refusal(res, fallback) }
    return { ok: true, value: (res.status === 204 ? undefined : await res.json()) as T }
  } catch {
    return { ok: false, message: fallback }
  }
}

export const listTrees = () => send<TreeSummary[]>('GET', '/api/trees', undefined, 'Your trees could not be loaded.')
export const getTree = (id: string) => send<Tree>('GET', `/api/trees/${encodeURIComponent(id)}`, undefined, 'This tree could not be loaded.')
export const createTree = (settings: TreeSettings) => send<Tree>('POST', '/api/trees', settings, 'The tree could not be created.')
export const renameTree = (id: string, title: string) =>
  send<Tree>('PATCH', `/api/trees/${encodeURIComponent(id)}`, { title }, 'The tree could not be renamed.')
export const deleteTree = (id: string) => send<void>('DELETE', `/api/trees/${encodeURIComponent(id)}`, undefined, 'The tree could not be deleted.')
export const exportUrl = (id: string) => `/api/trees/${encodeURIComponent(id)}/export`
export const addCustomChild = (treeId: string, parentId: string, node: { title: string; summary?: string; timeLabel?: string }) =>
  send<TreeNode>(
    'POST',
    `/api/trees/${encodeURIComponent(treeId)}/nodes/${encodeURIComponent(parentId)}/children`,
    node,
    'The node could not be added.',
  )
export const deleteNode = (treeId: string, nodeId: string) =>
  send<void>('DELETE', `/api/trees/${encodeURIComponent(treeId)}/nodes/${encodeURIComponent(nodeId)}`, undefined, 'The node could not be deleted.')

// ---------------------------------------------------------------- generation

/** What an accepted start, expand or retry will add. */
export interface Projection {
  projectedNodes: number
  projectedCalls: number
}

const nodePath = (treeId: string, nodeId: string) => `/api/trees/${encodeURIComponent(treeId)}/nodes/${encodeURIComponent(nodeId)}`

export const startGeneration = (treeId: string, idempotencyKey: string) =>
  send<Projection>('POST', `/api/trees/${encodeURIComponent(treeId)}/generate`, { idempotencyKey }, 'Generation could not be started.')
export const expandNode = (treeId: string, nodeId: string) =>
  send<Projection>('POST', `${nodePath(treeId, nodeId)}/expand`, {}, 'The node could not be expanded.')
export const retryNode = (treeId: string, nodeId: string) =>
  send<Projection>('POST', `${nodePath(treeId, nodeId)}/retry`, {}, 'The node could not be retried.')
/** Server-sent events: `node`, with the node, each time one of the tree's nodes is added or changes. */
export const treeEventsUrl = (treeId: string) => `/api/trees/${encodeURIComponent(treeId)}/events`

// ---------------------------------------------------------------- editing

/** What an edit or reroll of a node would do below it. */
export interface RegenerationSize {
  projectedNodes: number
  projectedCalls: number
  removedNodes: number
}

export interface NodeChanges {
  title?: string
  summary?: string
  timeLabel?: string
  timeOffset?: number
  divergence?: string
}

export const regenerationSize = (treeId: string, nodeId: string) =>
  send<RegenerationSize>('GET', `${nodePath(treeId, nodeId)}/regeneration`, undefined, 'The size of the change could not be worked out.')
export const editNode = (treeId: string, nodeId: string, version: number, changes: NodeChanges) =>
  send<RegenerationSize & { node: TreeNode }>('PATCH', nodePath(treeId, nodeId), { version, ...changes }, 'The node could not be saved.')
export const rerollNode = (treeId: string, nodeId: string) =>
  send<RegenerationSize>('POST', `${nodePath(treeId, nodeId)}/reroll`, {}, 'The node could not be rerolled.')
export const pinNode = (treeId: string, nodeId: string, pinned: boolean) =>
  send<TreeNode>(pinned ? 'PUT' : 'DELETE', `${nodePath(treeId, nodeId)}/pin`, undefined, 'The pin could not be changed.')
export const keepNode = (treeId: string, nodeId: string) =>
  send<TreeNode>('POST', `${nodePath(treeId, nodeId)}/keep`, {}, 'The node could not be kept.')
