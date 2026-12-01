import { runCommand } from './commands.js'

// install-runner.sh checks this too; a node started by hand may be older.
const major = Number(process.versions.node.split('.')[0])
if (major < 22) {
  process.stderr.write(`yoda-runner: needs Node.js 22 or later (this is ${process.versions.node})\n`)
  process.exit(1)
}

runCommand(process.argv.slice(2)).then(
  (code) => process.exit(code),
  (err: unknown) => {
    process.stderr.write(`${err instanceof Error ? err.message : String(err)}\n`)
    process.exit(1)
  },
)
