<script setup lang="ts">
import { computed, onMounted, ref } from 'vue'
import { addCustomChild, deleteNode, deleteTree, exportUrl, getTree, renameTree, type Tree, type TreeNode } from './api'

const props = defineProps<{ treeId: string }>()

const tree = ref<Tree | null>(null)
const loadError = ref<string | null>(null)
const error = ref<string | null>(null)
const busy = ref(false)
const newTitle = ref('')
const addingTo = ref<string | null>(null)
const childTitle = ref('')
const childSummary = ref('')

async function load() {
  const result = await getTree(props.treeId)
  if (result.ok) {
    tree.value = result.value
    newTitle.value = result.value.title
  } else {
    loadError.value = result.message
  }
}
onMounted(load)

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
          :style="{ marginLeft: `${node.depth * 24}px` }"
        >
          <strong>{{ node.title }}</strong>
          <span
            v-if="node.timeLabel"
            class="hint"
          > · {{ node.timeLabel }}</span>
          <p v-if="node.summary">
            {{ node.summary }}
          </p>
          <p class="actions">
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
