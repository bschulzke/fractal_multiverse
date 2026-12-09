<script setup lang="ts">
import { onMounted, ref } from 'vue'
import ApiKeyPage from './ApiKeyPage.vue'
import HomePage from './HomePage.vue'
import NewTreePage from './NewTreePage.vue'
import TreePage from './TreePage.vue'
import { getMe, signOut, type Me } from './api'

// A handful of pages, so the path is read directly rather than through a router.
const path = window.location.pathname.replace(/\/+$/, '') || '/'
const treeId = /^\/trees\/([0-9a-f-]{36})$/i.exec(path)?.[1] ?? null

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

    <template v-else-if="path === '/trees/new'">
      <NewTreePage
        v-if="me"
        :me="me"
      />
      <p v-else>
        <a href="/">Sign in</a> to create a tree.
      </p>
    </template>

    <template v-else-if="treeId">
      <TreePage
        v-if="me"
        :tree-id="treeId"
      />
      <p v-else>
        <a href="/">Sign in</a> to see your trees.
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
.tree-form {
  display: grid;
  gap: 12px;
  margin: 16px 0;
}
.tree-form label,
.actions label {
  display: grid;
  gap: 4px;
}
.tree-form .row {
  display: flex;
  flex-wrap: wrap;
  gap: 16px;
}
.tree-form input,
.tree-form textarea,
.tree-form select,
.actions input {
  font: inherit;
  padding: 8px;
}
.preview strong {
  color: #6fd3c4;
}
.hint {
  color: #b8b2d9;
}
.nodes {
  list-style: none;
  padding: 0;
}
.nodes li {
  border-left: 2px solid #3a3170;
  padding: 4px 0 4px 12px;
  margin: 8px 0;
}
.nodes p {
  margin: 4px 0;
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
