import vue from '@vitejs/plugin-vue'
import { defineConfig } from 'vite'

// In development, API calls go to the ASP.NET Core server (see server/.../launchSettings.json).
export default defineConfig({
  plugins: [vue()],
  server: {
    proxy: {
      '/api': 'http://localhost:5080',
    },
  },
})
