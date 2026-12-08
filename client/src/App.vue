<script setup lang="ts">
import { onMounted, ref } from 'vue'

type ApiStatus = 'checking' | 'ok' | 'down'

const status = ref<ApiStatus>('checking')

onMounted(async () => {
  try {
    const res = await fetch('/api/health')
    status.value = res.ok ? 'ok' : 'down'
  } catch {
    status.value = 'down'
  }
})

const labels: Record<ApiStatus, string> = {
  checking: 'Checking the API…',
  ok: 'API and database connected',
  down: 'API unreachable',
}
</script>

<template>
  <main>
    <h1>Multiverse Map</h1>
    <p :class="status">
      {{ labels[status] }}
    </p>
  </main>
</template>

<style>
:root {
  color-scheme: dark;
  background: #120f24;
  color: #efecff;
  font: 16px/1.5 system-ui, sans-serif;
}
body {
  margin: 0;
}
main {
  padding: 48px 24px;
  max-width: 720px;
  margin: 0 auto;
}
h1 {
  font-size: 40px;
  margin: 0 0 8px;
}
.ok {
  color: #6fd3c4;
}
.down {
  color: #ff6b86;
}
</style>
