// A scripted model on 127.0.0.1 for the opt-in end-to-end test of the real codex and opencode CLIs
// (agents-e2e.test.ts): the Responses API (codex) and chat completions (opencode). Nothing leaves the machine.
// argv: <script.json> <log file>. The script is a list of turns; a turn is a list of {call:{name,args}} or {text}.
// Only requests that offer tools take a turn (a title or summary request gets a short text).
import { appendFileSync, readFileSync } from 'node:fs'
import { createServer } from 'node:http'

const [, , scriptFile, logFile] = process.argv
let n = 0
const sse = (res, ev, data) => res.write(`${ev ? `event: ${ev}\n` : ''}data: ${JSON.stringify(data)}\n\n`)

const server = createServer((req, res) => {
  let body = ''
  req.on('data', (d) => (body += d))
  req.on('end', () => {
    let parsed = null
    try { parsed = JSON.parse(body) } catch {}
    if (req.url === '/reset') {
      n = 0
      return res.end('ok')
    }
    appendFileSync(logFile, `${JSON.stringify({ url: req.url, body: parsed })}\n`)
    if (req.method === 'GET') {
      res.writeHead(200, { 'content-type': 'application/json' })
      return res.end(JSON.stringify({ data: [{ id: 'mock-model', object: 'model' }], models: [] }))
    }
    const turns = JSON.parse(readFileSync(scriptFile, 'utf8'))
    const tools = Array.isArray(parsed?.tools) && parsed.tools.length > 0
    const turn = tools ? turns[Math.min(n++, turns.length - 1)] : [{ text: 'A title' }]
    res.writeHead(200, { 'content-type': 'text/event-stream' })
    if (req.url.includes('/responses')) {
      sse(res, 'response.created', { type: 'response.created', response: { id: `resp_${n}` } })
      turn.forEach((a, i) => {
        const item = a.call
          ? { type: 'function_call', id: `fc_${n}_${i}`, name: a.call.name, ...(a.call.namespace ? { namespace: a.call.namespace } : {}), arguments: JSON.stringify(a.call.args), call_id: `call_${n}_${i}` }
          : a.custom ? { type: 'custom_tool_call', id: `ct_${n}_${i}`, name: a.custom.name, input: a.custom.input, call_id: `call_${n}_${i}` }
          : { type: 'message', role: 'assistant', id: `msg_${n}_${i}`, content: [{ type: 'output_text', text: a.text }] }
        sse(res, 'response.output_item.done', { type: 'response.output_item.done', output_index: i, item })
      })
      sse(res, 'response.completed', { type: 'response.completed', response: { id: `resp_${n}`, usage: { input_tokens: 100, input_tokens_details: { cached_tokens: 40 }, output_tokens: 20, output_tokens_details: { reasoning_tokens: 5 }, total_tokens: 120 } } })
      return res.end()
    }
    const base = { id: `chatcmpl_${n}`, object: 'chat.completion.chunk', created: 1, model: 'mock-model' }
    const calls = turn.filter((a) => a.call)
    const text = turn.filter((a) => a.text).map((a) => a.text).join('\n')
    if (text) sse(res, null, { ...base, choices: [{ index: 0, delta: { role: 'assistant', content: text }, finish_reason: null }] })
    calls.forEach((a, i) => sse(res, null, { ...base, choices: [{ index: 0, delta: { tool_calls: [{ index: i, id: `call_${n}_${i}`, type: 'function', function: { name: a.call.name, arguments: JSON.stringify(a.call.args) } }] }, finish_reason: null }] }))
    sse(res, null, { ...base, choices: [{ index: 0, delta: {}, finish_reason: calls.length ? 'tool_calls' : 'stop' }], usage: { prompt_tokens: 100, completion_tokens: 20, total_tokens: 120 } })
    res.write('data: [DONE]\n\n')
    res.end()
  })
})
server.listen(0, '127.0.0.1', () => process.stdout.write(`${server.address().port}\n`))
