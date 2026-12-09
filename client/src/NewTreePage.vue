<script setup lang="ts">
import { computed, onMounted, ref } from 'vue'
import { createTree, getKey, type GenerationMode, type Me, type Model, type TimeMode } from './api'
import { firstStepSize, fullSize, plural } from './treeSize'

const props = defineProps<{ me: Me }>()

// Allowed ranges (accepted in PR #29; the server enforces the same).
const LIMITS = { breadth: [1, 5], depth: [1, 5], years: 1000 } as const

const title = ref('')
const seed = ref('')
const breadth = ref(3)
const depth = ref(4)
const tone = ref(50)
const timeMode = ref<TimeMode>('fixed')
const timeStep = ref(1)
const minJump = ref(1)
const maxJump = ref(10)
const generationMode = ref<GenerationMode>('full')
const model = ref<Model>('sonnet')

const hasKey = ref(true)
const busy = ref(false)
const error = ref<string | null>(null)

onMounted(async () => {
  hasKey.value = (await getKey(props.me.id)) !== null
})

const inRange = (n: number, [min, max]: readonly [number, number]) => Number.isInteger(n) && n >= min && n <= max

/** The projected size, shown before anything is generated; null while breadth or depth is out of range. */
const preview = computed(() => {
  if (!inRange(breadth.value, LIMITS.breadth) || !inRange(depth.value, LIMITS.depth)) return null
  return {
    step: firstStepSize(breadth.value, depth.value, generationMode.value),
    full: fullSize(breadth.value, depth.value),
  }
})

async function submit() {
  busy.value = true
  error.value = null
  const result = await createTree({
    title: title.value,
    seed: seed.value,
    breadth: breadth.value,
    depth: depth.value,
    tone: tone.value,
    timeMode: timeMode.value,
    ...(timeMode.value === 'fixed' ? { timeStep: timeStep.value } : { minJump: minJump.value, maxJump: maxJump.value }),
    generationMode: generationMode.value,
    model: model.value,
  })
  if (result.ok) {
    window.location.assign(`/trees/${result.value.id}`)
    return
  }
  error.value = result.message
  busy.value = false
}
</script>

<template>
  <section>
    <h2>New tree</h2>
    <p v-if="!hasKey">
      <a href="/settings/api-key">Add your Anthropic API key</a> before creating a tree.
    </p>

    <form
      class="tree-form"
      @submit.prevent="submit"
    >
      <label>Title
        <input
          v-model="title"
          maxlength="120"
          required
        >
      </label>
      <label>Seed
        <textarea
          v-model="seed"
          rows="4"
          maxlength="1200"
          required
          placeholder="The event the timelines branch from, real or fictional."
        />
      </label>

      <div class="row">
        <label>Breadth
          <input
            v-model.number="breadth"
            type="number"
            :min="LIMITS.breadth[0]"
            :max="LIMITS.breadth[1]"
            step="1"
            required
          >
        </label>
        <label>Depth
          <input
            v-model.number="depth"
            type="number"
            :min="LIMITS.depth[0]"
            :max="LIMITS.depth[1]"
            step="1"
            required
          >
        </label>
      </div>

      <label>Tone
        <input
          v-model.number="tone"
          type="range"
          min="0"
          max="100"
          step="1"
        >
        <span class="hint">{{ tone }} (0 plausible, 100 speculative)</span>
      </label>

      <div class="row">
        <label>Time mode
          <select v-model="timeMode">
            <option value="fixed">Fixed</option>
            <option value="adaptive">Adaptive</option>
          </select>
        </label>
        <label v-if="timeMode === 'fixed'">Time step (years)
          <input
            v-model.number="timeStep"
            type="number"
            min="0.01"
            :max="LIMITS.years"
            step="any"
            required
          >
        </label>
        <template v-else>
          <label>Minimum jump (years)
            <input
              v-model.number="minJump"
              type="number"
              min="0.01"
              :max="LIMITS.years"
              step="any"
              required
            >
          </label>
          <label>Maximum jump (years)
            <input
              v-model.number="maxJump"
              type="number"
              min="0.01"
              :max="LIMITS.years"
              step="any"
              required
            >
          </label>
        </template>
      </div>

      <div class="row">
        <label>Generation mode
          <select v-model="generationMode">
            <option value="full">Full</option>
            <option value="lazy">Lazy</option>
          </select>
        </label>
        <label>Model
          <select v-model="model">
            <option value="haiku">Haiku</option>
            <option value="sonnet">Sonnet</option>
            <option value="opus">Opus</option>
          </select>
        </label>
      </div>

      <div
        class="preview"
        aria-live="polite"
      >
        <template v-if="preview && generationMode === 'full'">
          <p>
            Projected size: <strong>{{ plural(preview.step.nodes, 'node', 'nodes') }}</strong> from
            <strong>{{ plural(preview.step.calls, 'Claude call', 'Claude calls') }}</strong>.
          </p>
        </template>
        <template v-else-if="preview">
          <p>
            First step (two levels): <strong>{{ plural(preview.step.nodes, 'node', 'nodes') }}</strong> from
            <strong>{{ plural(preview.step.calls, 'Claude call', 'Claude calls') }}</strong>.
          </p>
          <p class="hint">
            Fully expanded, up to {{ plural(preview.full.nodes, 'node', 'nodes') }}; the rest are generated as you expand nodes.
          </p>
        </template>
        <p v-else>
          Choose a breadth and depth from 1 to 5 to see the projected size.
        </p>
      </div>

      <button
        type="submit"
        :disabled="busy"
      >
        Create tree
      </button>
    </form>

    <p
      v-if="error"
      class="error"
      role="alert"
    >
      {{ error }}
    </p>
  </section>
</template>
