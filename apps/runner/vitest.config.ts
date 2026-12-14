import { defineConfig } from 'vitest/config'

export default defineConfig({
  test: {
    name: 'runner',
    include: ['test/**/*.test.ts'],
    // The same answer on every machine for what this machine's claude CLI supports (a test asks for more itself).
    setupFiles: ['test/setup.ts'],
  },
})
