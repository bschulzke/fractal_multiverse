<script setup lang="ts">
import { onMounted, ref } from 'vue'
import ApiKeyPage from './ApiKeyPage.vue'
import HomePage from './HomePage.vue'
import { getMe, signOut, type Me } from './api'

// Two pages so far, so the path is read directly rather than through a router.
const path = window.location.pathname.replace(/\/+$/, '') || '/'

const me = ref<Me | null>(null)
const loaded = ref(false)

onMounted(async () => {
  try {
    me.value = await getMe()
  } finally {
    loaded.value = true
  }
})

async function onSignOut() {
  await signOut()
  window.location.assign('/')
}
</script>

<template>
  <main>
    <h1><a href="/">Multiverse Map</a></h1>

    <p v-if="!loaded">
      Loading…
    </p>

    <template v-else-if="path === '/settings/api-key'">
      <ApiKeyPage
        v-if="me"
        :me="me"
      />
      <p v-else>
        <a href="/">Sign in</a> to manage your Anthropic API key.
      </p>
    </template>

    <HomePage
      v-else-if="path === '/'"
      :me="me"
      @sign-out="onSignOut"
    />

    <p v-else>
      Page not found. <a href="/">Go to the home page</a>.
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
h1 a {
  color: inherit;
  text-decoration: none;
}
a {
  color: #a99bff;
}
.actions {
  display: flex;
  flex-wrap: wrap;
  gap: 12px;
  align-items: center;
}
a.button,
button {
  font: inherit;
  padding: 8px 16px;
  border-radius: 6px;
  border: 1px solid #a99bff;
  background: #241d48;
  color: #efecff;
  text-decoration: none;
  cursor: pointer;
}
button:disabled {
  opacity: 0.6;
  cursor: default;
}
.key-form {
  display: flex;
  flex-wrap: wrap;
  gap: 12px;
  align-items: end;
}
.key-form label {
  display: block;
}
.key-form input {
  font: inherit;
  padding: 8px;
  min-width: 280px;
}
.notice,
.error {
  color: #ff6b86;
}
.ok {
  color: #6fd3c4;
}
</style>
