<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref } from 'vue'
import {
  addCustomChild,
  deleteNode,
  deleteTree,
  expandNode,
  exportUrl,
  getTree,
  renameTree,
  retryNode,
  startGeneration,
  treeEventsUrl,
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

// Changes that arrive while the tree is loading are applied again on top of what loaded,
// so a slower load never undoes a newer change.
let loading = 0
let arrivedWhileLoading: TreeNode[] = []
let events: EventSource | null = null

async function load() {
  loading++
  const result = await getTree(props.treeId)
  loading--
  if (result.ok) {
    tree.value = result.value
    newTitle.value = result.value.title
    const replay = arrivedWhileLoading
    if (loading === 0) arrivedWhileLoading = []
    for (const node of replay) apply(node)
  } else {
    loadError.value = result.message
  }
}

/** Adds a node, or replaces it with its newer state. */
function apply(node: TreeNode) {
  if (loading > 0) arrivedWhileLoading.push(node)
  const current = tree.value
  if (!current) return
  const at = current.nodes.findIndex((n) => n.id === node.id)
  if (at >= 0) current.nodes.splice(at, 1, node)
  else current.nodes.push(node)
}

onMounted(() => {
  // Live updates: every new node and status change. Each (re)connection reloads the tree,
  // so nothing missed while disconnected stays missing.
  events = new EventSource(treeEventsUrl(props.treeId))
  events.addEventListener('open', () => void load())
  events.addEventListener('node', (e) => apply(JSON.parse((e as MessageEvent<string>).data) as TreeNode))
  void load()
})
onUnmounted(() => events?.close())

const STATUS_WORDS: Record<string, string> = { pending: 'Pending', generating: 'Generating', error: 'Error' }

const hasGenerated = computed(() => tree.value?.nodes.some((n) => n.origin === 'generated') ?? false)
const inProgress = computed(() => tree.value?.nodes.some((n) => n.status === 'pending' || n.status === 'generating') ?? false)
/** Before anything is generated, the tree offers to start, with what that will add. */
const canGenerate = computed(() => tree.value !== null && !hasGenerated.value && !inProgress.value)
const projected = computed(() => (tree.value ? firstStepSize(tree.value.breadth, tree.value.depth, tree.value.generationMode) : null))

function hasGeneratedChildren(node: TreeNode): boolean {
  return tree.value?.nodes.some((n) => n.parentId === node.id && n.origin === 'generated') ?? false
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
