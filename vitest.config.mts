import { resolve } from 'node:path'
import { defineConfig } from 'vitest/config'
export default defineConfig({
  resolve: { alias: { '@shared': resolve('src/shared') } },
  test: { include: ['test/**/*.test.ts', 'test/**/*.test.tsx'], globalSetup: ['test/globalSetup.ts'], setupFiles: ['test/setup.ts'], testTimeout: 30000 }
})
