import { Server } from '@modelcontextprotocol/sdk/server/index.js'
import { toJsonSchemaCompat } from '@modelcontextprotocol/sdk/server/zod-json-schema-compat.js'
import { CallToolRequestSchema, ListToolsRequestSchema, type CallToolResult, type Tool } from '@modelcontextprotocol/sdk/types.js'
import type { FastifyBaseLogger } from 'fastify'
import { z, ZodError } from 'zod'
import { HttpError } from '../auth/plugin.js'
import { VERSION } from '../version.js'

export type ToolDef<S extends z.AnyZodObject> = {
  description: string
  input: S
  run: (input: z.infer<S>) => Promise<unknown>
}

export const defineTool = <S extends z.AnyZodObject>(t: ToolDef<S>) => t as unknown as ToolDef<z.AnyZodObject>

const text = (value: unknown, isError = false): CallToolResult => ({ content: [{ type: 'text', text: JSON.stringify(value) }], ...(isError ? { isError: true } : {}) })

const zodReason = (err: ZodError) =>
  err.issues
    .slice(0, 5)
    .map((i) => (i.path.length ? `${i.path.join('.')}: ${i.message}` : i.message))
    .join('; ')

/**
 * A stateless MCP server over a fixed set of tools (the handoff tools, code-agent-handoff §9.3), with the runner
 * server's error shape: `validation` for bad input, the HttpError code (and reason) for refusals, `internal` else.
 */
export function serveTools(tools: Record<string, ToolDef<z.AnyZodObject>>, log: FastifyBaseLogger, logCtx: Record<string, string>): Server {
  const server = new Server({ name: 'yoda-core', version: VERSION }, { capabilities: { tools: {} } })
  const listed: Tool[] = Object.entries(tools).map(([name, t]) => ({ name, description: t.description, inputSchema: toJsonSchemaCompat(t.input) as Tool['inputSchema'] }))
  server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: listed }))
  server.setRequestHandler(CallToolRequestSchema, async (request) => {
    const { name, arguments: args } = request.params
    const t = Object.hasOwn(tools, name) ? tools[name] : undefined
    if (!t) return text({ code: 'unknown_tool' }, true)
    const parsed = t.input.safeParse(args ?? {})
    if (!parsed.success) return text({ code: 'validation', reason: zodReason(parsed.error) }, true)
    try {
      return text(await t.run(parsed.data))
    } catch (err) {
      if (err instanceof HttpError) {
        const { error, reason } = err.body
        return text(reason ? { code: error, reason } : { code: error }, true)
      }
      if (err instanceof ZodError) return text({ code: 'validation', reason: zodReason(err) }, true)
      const e = err instanceof Error ? err : new Error(String(err))
      log.error({ err: { name: e.name, message: e.message, stack: e.stack }, tool: name, ...logCtx }, 'mcp tool failed')
      return text({ code: 'internal' }, true)
    }
  })
  return server
}
