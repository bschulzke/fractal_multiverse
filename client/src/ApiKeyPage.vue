<script setup lang="ts">
import { onMounted, ref } from 'vue'
import { deleteKey, getKey, saveKey, type KeyInfo, type Me } from './api'

const props = defineProps<{ me: Me }>()

const current = ref<KeyInfo | null>(null)
const loaded = ref(false)
const draft = ref('')
const busy = ref(false)
const error = ref<string | null>(null)
const status = ref<string | null>(null)

onMounted(async () => {
  current.value = await getKey(props.me.id)
  loaded.value = true
})

async function save() {
  const key = draft.value.trim()
  if (!key) return
  busy.value = true
  error.value = null
  status.value = null
  try {
    const result = await saveKey(props.me.id, key)
    if (result.ok) {
      current.value = result.key
      status.value = 'Key saved.'
    } else {
      error.value = result.message
    }
  } catch {
    error.value = 'Your key could not be saved. Please try again.'
  } finally {
    // The key never stays in the page, whatever the outcome.
    draft.value = ''
    busy.value = false
  }
}

async function remove() {
  busy.value = true
  error.value = null
  status.value = null
  try {
    if (await deleteKey(props.me.id)) {
      current.value = null
      status.value = 'Key deleted. All generation has stopped.'
    } else {
      error.value = 'Your key could not be deleted. Please try again.'
    }
  } finally {
    busy.value = false
  }
}
</script>

<template>
  <section>
    <h2>Anthropic API key</h2>
    <p class="explanation">
      Your API key pays for the text this app generates, so we treat it like a password. When you add it, we check
      that it works, then store it encrypted. It's decrypted only while one of your generation jobs is running, and
      it's never shown back to you or written to our logs. We also keep a one-way fingerprint of it, so the same key
      can't be used by more than one account. You can delete your key at any time, which stops all generation right
      away. We recommend creating a separate key just for this app, so you can revoke it in the Anthropic Console
      without affecting anything else.
    </p>

    <p v-if="loaded && current">
      Your saved key ends in <span
        data-sensitive
        class="hint"
      >…{{ current.hint }}</span>.
    </p>
    <p v-else-if="loaded">
      You haven't added a key yet.
    </p>

    <form
      class="key-form"
      @submit.prevent="save"
    >
      <div data-sensitive>
        <label for="api-key">Anthropic API key</label>
        <input
          id="api-key"
          v-model="draft"
          data-sensitive
          type="password"
          autocomplete="off"
          spellcheck="false"
          required
        >
      </div>
      <button
        type="submit"
        :disabled="busy"
      >
        Save key
      </button>
    </form>

    <p
      v-if="error"
      class="error"
      role="alert"
    >
      {{ error }}
    </p>
    <p
      v-if="status"
      class="ok"
      role="status"
    >
      {{ status }}
    </p>

    <p v-if="current">
      <button
        type="button"
        :disabled="busy"
        @click="remove"
      >
        Delete key
      </button>
    </p>
  </section>
</template>
