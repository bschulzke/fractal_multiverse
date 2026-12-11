<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref } from 'vue'
import {
  addCustomChild,
  deleteNode,
  deleteTree,
  editNode,
  expandNode,
  exportUrl,
  getTree,
  keepNode,
  pinNode,
  regenerationSize,
  renameTree,
  rerollNode,
  retryNode,
  startGeneration,
  treeEventsUrl,
  type NodeChanges,
  type RegenerationSize,
  type Tree,
  type TreeNode,
} from './api'
import { firstStepSize, plural } from './treeSize'

const props = defineProps<{ treeId: string }>()

const tree = ref<Tree | null>(null)
const loadError = ref<string | null>(null)
const error = ref<string | null>(null)
const busy = ref(false)
const newTitle = ref('')
const addingTo = ref<string | null>(null)
const childTitle = ref('')
const childSummary = ref('')

// The one node being edited or rerolled, with the size of what that would regenerate.
const editing = ref<string | null>(null)
const rerolling = ref<string | null>(null)
const size = ref<RegenerationSize | null>(null)
const form = ref({ title: '', summary: '', timeLabel: '', divergence: '' })

// Changes that arrive while the tree is loading are applied again on top of what loaded,
// so a slower load never undoes a newer change. Loads can overlap; a load that returns after a
// newer one has been shown is dropped.
let loading = 0
let arrivedWhileLoading: TreeNode[] = []
let started = 0
let shown = 0
let events: EventSource | null = null

async function load() {
  loading++
  const seq = ++started
  const result = await getTree(props.treeId)
  loading--
  const replay = arrivedWhileLoading
  if (loading === 0) arrivedWhileLoading = []
  if (seq < shown) return
  if (result.ok) {
    shown = seq
    // Keep a title the user is typing: only follow the tree's title while the field still shows it.
    if (!tree.value || newTitle.value === tree.value.title) newTitle.value = result.value.title
    tree.value = result.value
    for (const node of replay) put(node)
  } else {
    loadError.value = result.message
  }
}

/** Adds a node, or replaces it with its newer state, and remembers it if a load is under way. */
function apply(node: TreeNode) {
  if (loading > 0) arrivedWhileLoading.push(node)
  put(node)
}

function put(node: TreeNode) {
  const current = tree.value
  if (!current) return
  const at = current.nodes.findIndex((n) => n.id === node.id)
  if (at >= 0) current.nodes.splice(at, 1, node)
  else current.nodes.push(node)
}

// A finished regeneration removes nodes, and removals send no event: shortly after a burst of
// changes, the tree is loaded again so removed nodes leave the page.
let reloadTimer: ReturnType<typeof setTimeout> | undefined
function reloadSoon() {
  clearTimeout(reloadTimer)
  reloadTimer = setTimeout(() => void load(), 300)
}

onMounted(() => {
  // Live updates: every new node and status change. Each (re)connection reloads the tree,
  // so nothing missed while disconnected stays missing.
  events = new EventSource(treeEventsUrl(props.treeId))
  events.addEventListener('open', () => void load())
  events.addEventListener('node', (e) => {
    apply(JSON.parse((e as MessageEvent<string>).data) as TreeNode)
    reloadSoon()
  })
  void load()
})
onUnmounted(() => {
  events?.close()
  clearTimeout(reloadTimer)
})

const STATUS_WORDS: Record<string, string> = { pending: 'Pending', generating: 'Generating', error: 'Error' }

/** Edited nodes were generated too; only the seed and custom nodes weren't. */
const hasGenerated = computed(() => tree.value?.nodes.some((n) => n.origin !== 'custom') ?? false)
const inProgress = computed(() => tree.value?.nodes.some((n) => n.status === 'pending' || n.status === 'generating') ?? false)
/** Before anything is generated, the tree offers to start, with what that will add. */
const canGenerate = computed(() => tree.value !== null && !hasGenerated.value && !inProgress.value)
const projected = computed(() => (tree.value ? firstStepSize(tree.value.breadth, tree.value.depth, tree.value.generationMode) : null))

function hasGeneratedChildren(node: TreeNode): boolean {
  return tree.value?.nodes.some((n) => n.parentId === node.id && n.origin !== 'custom') ?? false
}

/** Generated and edited nodes can be pinned and rerolled; the seed and custom nodes can't. */
function isGenerated(node: TreeNode): boolean {
  return node.parentId !== null && (node.origin === 'generated' || node.origin === 'edited')
}

function canReroll(node: TreeNode): boolean {
  return tree.value !== null && isGenerated(node) && node.depth < tree.value.depth
}

/** In a lazy tree, a ready node below the seed with room under it and no generated children yet. */
function canExpand(node: TreeNode): boolean {
  const t = tree.value
  return t !== null && t.generationMode === 'lazy' && node.parentId !== null && node.status === 'ready'
    && node.depth < t.depth && !hasGeneratedChildren(node)
}

/** Nodes in reading order: each node followed by its children, depth first. */
const ordered = computed<TreeNode[]>(() => {
  const nodes = tree.value?.nodes ?? []
  const children = new Map<string | null, TreeNode[]>()
  for (const n of nodes) children.set(n.parentId, [...(children.get(n.parentId) ?? []), n])
  for (const list of children.values()) list.sort((a, b) => a.sortOrder - b.sortOrder)
  const out: TreeNode[] = []
  const visit = (n: TreeNode) => {
    out.push(n)
    for (const c of children.get(n.id) ?? []) visit(c)
  }
  for (const root of children.get(null) ?? []) visit(root)
  return out
})

async function run(action: () => Promise<{ ok: boolean; message?: string }>) {
  busy.value = true
  error.value = null
  const result = await action()
  if (!result.ok) error.value = result.message ?? 'Something went wrong.'
  busy.value = false
  return result.ok
}

async function rename() {
  if (await run(() => renameTree(props.treeId, newTitle.value))) await load()
}

async function removeTree() {
  if (!window.confirm('Delete this tree and every node in it?')) return
  if (await run(() => deleteTree(props.treeId))) window.location.assign('/')
}

async function addChild(parentId: string) {
  const ok = await run(() => addCustomChild(props.treeId, parentId, { title: childTitle.value, summary: childSummary.value }))
  if (ok) {
    addingTo.value = null
    childTitle.value = ''
    childSummary.value = ''
    await load()
  }
}

async function generate() {
  // One key per click: a repeated request (a retry by the browser) starts nothing new.
  if (await run(() => startGeneration(props.treeId, crypto.randomUUID()))) await load()
}

async function expand(node: TreeNode) {
  if (await run(() => expandNode(props.treeId, node.id))) await load()
}

async function retry(node: TreeNode) {
  if (await run(() => retryNode(props.treeId, node.id))) await load()
}

function sizeText(s: RegenerationSize): string {
  return `Regenerating adds ${plural(s.projectedNodes, 'new node', 'new nodes')} from ${plural(s.projectedCalls, 'Claude call', 'Claude calls')}; ${plural(s.removedNodes, 'node', 'nodes')} removed.`
}

async function showSize(node: TreeNode) {
  size.value = null
  const result = await regenerationSize(props.treeId, node.id)
  if (result.ok) size.value = result.value
  else error.value = result.message
}

function closeForms() {
  editing.value = null
  rerolling.value = null
  size.value = null
}

async function startEdit(node: TreeNode) {
  closeForms()
  editing.value = node.id
  form.value = { title: node.title, summary: node.summary, timeLabel: node.timeLabel, divergence: node.divergence }
  await showSize(node)
}

async function startReroll(node: TreeNode) {
  closeForms()
  rerolling.value = node.id
  await showSize(node)
}

async function save(node: TreeNode) {
  const changes: NodeChanges = {}
  for (const field of ['title', 'summary', 'timeLabel', 'divergence'] as const) {
    if (form.value[field] !== node[field]) changes[field] = form.value[field]
  }
  if (Object.keys(changes).length === 0) {
    closeForms()
    return
  }
  let saved: TreeNode | null = null
  const ok = await run(async () => {
    const result = await editNode(props.treeId, node.id, node.version, changes)
    if (result.ok) saved = result.value.node
    return result
  })
  if (ok && saved) {
    apply(saved)
    closeForms()
  }
}

async function reroll(node: TreeNode) {
  if (await run(() => rerollNode(props.treeId, node.id))) {
    closeForms()
    await load()
  }
}

async function setPinned(node: TreeNode, pinned: boolean) {
  await run(async () => {
    const result = await pinNode(props.treeId, node.id, pinned)
    if (result.ok) apply(result.value)
    return result
  })
}

async function keep(node: TreeNode) {
  await run(async () => {
    const result = await keepNode(props.treeId, node.id)
    if (result.ok) apply(result.value)
    return result
  })
}

async function removeNode(node: TreeNode) {
  if (!window.confirm(`Delete “${node.title}” and everything below it?`)) return
  if (await run(() => deleteNode(props.treeId, node.id))) await load()
}
</script>

<template>
  <section>
    <p v-if="loadError">
      {{ loadError }} <a href="/">Back to your trees</a>.
    </p>
    <p v-else-if="!tree">
      Loading…
    </p>
    <template v-else>
      <h2>{{ tree.title }}</h2>
      <p class="hint">
        Breadth {{ tree.breadth }}, depth {{ tree.depth }}, {{ tree.generationMode }} mode, {{ tree.model }},
        {{ tree.timeMode === 'fixed' ? `${tree.timeStep}-year steps` : `jumps of ${tree.minJump}–${tree.maxJump} years` }},
        tone {{ tree.tone }}. {{ tree.nodes.length }} {{ tree.nodes.length === 1 ? 'node' : 'nodes' }}.
      </p>

      <form
        class="actions"
        @submit.prevent="rename"
      >
        <label>Tree title
          <input
            v-model="newTitle"
            maxlength="120"
            required
          >
        </label>
        <button
          type="submit"
          :disabled="busy"
        >
          Rename
        </button>
        <a
          class="button"
          :href="exportUrl(tree.id)"
        >Export JSON</a>
        <button
          type="button"
          :disabled="busy"
          @click="removeTree"
        >
          Delete tree
        </button>
      </form>

      <p
        v-if="canGenerate && projected"
        class="actions"
      >
        <span>Generating adds {{ plural(projected.nodes, 'node', 'nodes') }} from {{ plural(projected.calls, 'Claude call', 'Claude calls') }}.</span>
        <button
          type="button"
          :disabled="busy"
          @click="generate"
        >
          Generate
        </button>
      </p>

      <p
        v-if="error"
        class="error"
        role="alert"
      >
        {{ error }}
      </p>

      <ol class="nodes">
        <li
          v-for="node in ordered"
          :key="node.id"
          :data-node-id="node.id"
          :style="{ marginLeft: `${node.depth * 24}px` }"
        >
          <strong>{{ node.title }}</strong>
          <span
            v-if="STATUS_WORDS[node.status]"
            class="status"
          > {{ STATUS_WORDS[node.status] }}</span>
          <span
            v-if="node.pinned"
            class="status"
          > Pinned</span>
          <span
            v-if="node.stale"
            class="status"
          > Stale</span>
          <span
            v-if="node.timeLabel"
            class="hint"
          > · {{ node.timeLabel }}</span>
          <p v-if="node.summary">
            {{ node.summary }}
          </p>
          <p
            v-if="node.status === 'error'"
            class="error"
          >
            {{ node.error ?? 'Generation failed.' }}
          </p>
          <p class="actions">
            <button
              v-if="node.status === 'error'"
              type="button"
              :disabled="busy"
              @click="retry(node)"
            >
              Retry
            </button>
            <button
              v-if="canExpand(node)"
              type="button"
              :disabled="busy"
              @click="expand(node)"
            >
              Expand
            </button>
            <button
              type="button"
              :disabled="busy"
              @click="editing === node.id ? closeForms() : startEdit(node)"
            >
              Edit
            </button>
            <button
              v-if="canReroll(node)"
              type="button"
              :disabled="busy"
              @click="rerolling === node.id ? closeForms() : startReroll(node)"
            >
              Reroll
            </button>
            <button
              v-if="isGenerated(node) && !node.pinned"
              type="button"
              :disabled="busy"
              @click="setPinned(node, true)"
            >
              Pin
            </button>
            <button
              v-if="isGenerated(node) && node.pinned"
              type="button"
              :disabled="busy"
              @click="setPinned(node, false)"
            >
              Unpin
            </button>
            <button
              v-if="node.stale"
              type="button"
              :disabled="busy"
              @click="keep(node)"
            >
              Keep
            </button>
            <button
              v-if="node.depth < tree.depth"
              type="button"
              :disabled="busy"
              @click="addingTo = addingTo === node.id ? null : node.id"
            >
              Add custom child
            </button>
            <button
              v-if="node.parentId !== null"
              type="button"
              :disabled="busy"
              @click="removeNode(node)"
            >
              Delete node
            </button>
          </p>
          <form
            v-if="editing === node.id"
            class="tree-form"
            @submit.prevent="save(node)"
          >
            <label>Title
              <input
                v-model="form.title"
                maxlength="120"
                required
              >
            </label>
            <label>Summary
              <textarea
                v-model="form.summary"
                rows="3"
                maxlength="1200"
              />
            </label>
            <label>Time label
              <input
                v-model="form.timeLabel"
                maxlength="60"
              >
            </label>
            <label>Divergence
              <textarea
                v-model="form.divergence"
                rows="2"
                maxlength="200"
              />
            </label>
            <p
              v-if="size"
              class="hint"
            >
              {{ sizeText(size) }}
            </p>
            <button
              type="submit"
              :disabled="busy"
            >
              Save
            </button>
          </form>
          <p
            v-if="rerolling === node.id"
            class="actions"
          >
            <span v-if="size">{{ sizeText(size) }}</span>
            <button
              type="button"
              :disabled="busy || !size"
              @click="reroll(node)"
            >
              Confirm
            </button>
          </p>
          <form
            v-if="addingTo === node.id"
            class="tree-form"
            @submit.prevent="addChild(node.id)"
          >
            <label>Child title
              <input
                v-model="childTitle"
                maxlength="120"
                required
              >
            </label>
            <label>Child summary
              <textarea
                v-model="childSummary"
                rows="3"
                maxlength="1200"
              />
            </label>
            <button
              type="submit"
              :disabled="busy"
            >
              Add
            </button>
          </form>
        </li>
      </ol>
    </template>
  </section>
</template>
