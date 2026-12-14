import { claudeAutoModeSupport, resetClaudeAutoModeSupport } from '../src/executors/claude.js'

// 1.82.0: runs do not depend on this machine's claude CLI: it has no auto mode here (tests that need one set it).
resetClaudeAutoModeSupport()
claudeAutoModeSupport(() => '')
