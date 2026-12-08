import { createApp } from 'vue'
import App from './App.vue'

createApp(App).mount('#app')

// CANARY: type error
export const canaryTypeError: number = 'not a number'
