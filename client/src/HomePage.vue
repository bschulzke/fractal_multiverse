<script setup lang="ts">
import { computed, onMounted, ref } from 'vue'
import { listTrees, type Me, type TreeSummary } from './api'

const props = defineProps<{ me: Me | null }>()
const emit = defineEmits<{ signOut: [] }>()

// Set by the server when a sign-in didn't sign anyone in.
const signInMessages: Record<string, string> = {
  limit:
    'Sign-in refused: too many new accounts have been created from your network today. The limit is 3 per day; please try again tomorrow.',
  cancelled: 'Sign-in was cancelled.',
  failed: 'Sign-in didn’t work. Please try again.',
}
const trees = ref<TreeSummary[] | null>(null)
onMounted(async () => {
  if (!props.me) return
  const result = await listTrees()
  trees.value = result.ok ? result.value : []
})

const notice = computed(() => {
  const reason = new URLSearchParams(window.location.search).get('signin')
  return reason ? (signInMessages[reason] ?? null) : null
})
</script>

<template>
  <section>
    <p
      v-if="notice"
      class="notice"
      role="alert"
    >
      {{ notice }}
    </p>

    <template v-if="props.me">
      <p>
        Signed in as <span data-sensitive>{{ props.me.email }}</span>.
      </p>
      <p v-if="!props.me.activatedAt">
        Add your Anthropic API key to start mapping alternate timelines.
      </p>
      <h2>Your trees</h2>
      <p v-if="trees && trees.length === 0">
        No trees yet.
      </p>
      <ul v-else-if="trees">
        <li
          v-for="tree in trees"
          :key="tree.id"
        >
          <a :href="`/trees/${tree.id}`">{{ tree.title }}</a>
        </li>
      </ul>
      <p class="actions">
        <a
          class="button"
          href="/trees/new"
        >New tree</a>
        <a href="/settings/api-key">Anthropic API key settings</a>
        <button
          type="button"
          @click="emit('signOut')"
        >
          Sign out
        </button>
      </p>
    </template>

    <template v-else>
      <p>Grow a branching map of alternate timelines from a single event.</p>
      <p class="actions">
        <a
          class="button"
          href="/api/auth/signin/google"
        >Sign in with Google</a>
        <a
          class="button"
          href="/api/auth/signin/github"
        >Sign in with GitHub</a>
      </p>
    </template>
  </section>
</template>
