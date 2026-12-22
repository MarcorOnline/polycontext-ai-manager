// Finto server di modelli: Responses, Messages, Chat Completions. Copione: elenco di passi, uno per richiesta principale.
import http from 'node:http'
export function mock() {
  let steps = [], n = 0
  const seen = []
  const server = http.createServer(async (req, res) => {
    let raw = ''; for await (const c of req) raw += c
    let body = {}; try { body = JSON.parse(raw) } catch {}
    seen.push({ url: req.url, body })
    // Le richieste di servizio (titolo, riassunti) non hanno strumenti. Codex li può mettere in `input`.
    const main = !!body.tools?.length || !!(Array.isArray(body.input) && body.input.some(i => i.type === 'additional_tools'))
    if (req.method !== 'POST' || /count_tokens/.test(req.url)) { res.setHeader('content-type', 'application/json'); return res.end(JSON.stringify(/count_tokens/.test(req.url) ? { input_tokens: 1 } : { data: [], models: [] })) }
    const step = main ? steps[n++] : undefined
    const id = 'x' + seen.length
    res.setHeader('content-type', 'text/event-stream')
    const ev = (type, d) => res.write('event: ' + type + '\ndata: ' + JSON.stringify({ type, ...d }) + '\n\n')
    if (/responses/.test(req.url)) {
      ev('response.created', { response: { id } })
      ev('response.output_item.done', { item: step ? (step.input !== undefined && typeof step.input === 'string'
        ? { type: 'custom_tool_call', call_id: 'c' + id, name: step.name, input: step.input }
        : { type: 'function_call', call_id: 'c' + id, name: step.name, namespace: step.namespace, arguments: JSON.stringify(step.input) })
        : { type: 'message', role: 'assistant', id: 'm' + id, content: [{ type: 'output_text', text: 'done' }] } })
      ev('response.completed', { response: { id, usage: { input_tokens: 1, input_tokens_details: null, output_tokens: 1, output_tokens_details: null, total_tokens: 2 } } })
    } else if (/messages/.test(req.url)) {
      ev('message_start', { message: { id, type: 'message', role: 'assistant', model: body.model, content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 1, output_tokens: 1 } } })
      if (step) {
        ev('content_block_start', { index: 0, content_block: { type: 'tool_use', id: 'toolu_' + id, name: step.name, input: {} } })
        ev('content_block_delta', { index: 0, delta: { type: 'input_json_delta', partial_json: JSON.stringify(step.input) } })
      } else {
        ev('content_block_start', { index: 0, content_block: { type: 'text', text: '' } })
        ev('content_block_delta', { index: 0, delta: { type: 'text_delta', text: 'done' } })
      }
      ev('content_block_stop', { index: 0 })
      ev('message_delta', { delta: { stop_reason: step ? 'tool_use' : 'end_turn', stop_sequence: null }, usage: { output_tokens: 1 } })
      ev('message_stop', {})
    } else {
      const c = (delta, finish_reason = null) => res.write('data: ' + JSON.stringify({ id, object: 'chat.completion.chunk', created: 1, model: 'm', choices: [{ index: 0, delta, finish_reason }] }) + '\n\n')
      if (step) { c({ role: 'assistant', tool_calls: [{ index: 0, id: 'c' + id, type: 'function', function: { name: step.name, arguments: JSON.stringify(step.input) } }] }); c({}, 'tool_calls') }
      else { c({ role: 'assistant', content: 'done' }); c({}, 'stop') }
      res.write('data: [DONE]\n\n')
    }
    res.end()
  })
  return { seen, script(s) { steps = s; n = 0; seen.length = 0 }, listen: () => new Promise(r => server.listen(0, '127.0.0.1', () => r(server.address().port))), close: () => { server.closeAllConnections(); server.close() } }
}
