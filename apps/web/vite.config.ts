import tailwindcss from '@tailwindcss/vite'
import react from '@vitejs/plugin-react'
import { defineConfig } from 'vite'

const daemon = `http://127.0.0.1:${process.env.NUONUO_PORT || 7420}`

export default defineConfig({
  base: './',
  plugins: [react(), tailwindcss()],
  server: {
    port: 5173,
    strictPort: true,
    proxy: {
      '/v1': { target: daemon, changeOrigin: false },
      '/plugin': { target: daemon, changeOrigin: false },
      '/plugin-window': { target: daemon, changeOrigin: false },
    },
  },
  build: {
    outDir: 'dist',
    emptyOutDir: true,
    chunkSizeWarningLimit: 700,
    rollupOptions: {
      output: {
        entryFileNames: 'assets/index-[hash].js',
        manualChunks(id) {
          const normalized = id.replace(/\\/g, '/')
          if (!normalized.includes('/node_modules/')) return undefined
          if (
            normalized.includes('/react/') ||
            normalized.includes('/react-dom/') ||
            normalized.includes('/scheduler/') ||
            normalized.includes('/@tanstack/')
          ) {
            return 'vendor-react'
          }
          if (
            normalized.includes('/react-markdown/') ||
            normalized.includes('/remark-') ||
            normalized.includes('/rehype-') ||
            normalized.includes('/unified/') ||
            normalized.includes('/micromark') ||
            normalized.includes('/mdast-') ||
            normalized.includes('/hast-') ||
            normalized.includes('/unist-') ||
            normalized.includes('/vfile') ||
            normalized.includes('/devlop/') ||
            normalized.includes('/property-information/') ||
            normalized.includes('/space-separated-tokens/') ||
            normalized.includes('/comma-separated-tokens/') ||
            normalized.includes('/decode-named-character-reference/') ||
            normalized.includes('/character-entities') ||
            normalized.includes('/html-url-attributes/') ||
            normalized.includes('/trim-lines/') ||
            normalized.includes('/bail/') ||
            normalized.includes('/is-plain-obj/') ||
            normalized.includes('/trough/') ||
            normalized.includes('/zwitch/') ||
            normalized.includes('/ccount/') ||
            normalized.includes('/markdown-table/') ||
            normalized.includes('/longest-streak/') ||
            normalized.includes('/escape-string-regexp/')
          ) {
            return 'vendor-markdown'
          }
          if (
            normalized.includes('/motion/') ||
            normalized.includes('/framer-motion/') ||
            normalized.includes('/@animate-ui/') ||
            normalized.includes('/radix-ui/') ||
            normalized.includes('/@radix-ui/')
          ) {
            return 'vendor-motion'
          }
          if (normalized.includes('/lucide-react/')) {
            return 'vendor-icons'
          }
          return undefined
        },
      },
    },
  },
})
