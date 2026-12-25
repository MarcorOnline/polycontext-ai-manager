// Server MCP HTTP con OAuth finto: /authorize approva da solo e torna subito al redirect. Porta casuale, stampata su stdout.
// DENY=1 rifiuta l'autorizzazione; WAIT=1 lascia /authorize in sospeso (utente che non completa il browser).
import http from 'node:http'

const tokens = new Set()
const server = http.createServer(async (req, res) => {
  const base = `http://127.0.0.1:${server.address().port}`
  const url = new URL(req.url, base)
  let body = ''
  for await (const c of req) body += c
  const json = (code, v, headers = {}) => res.writeHead(code, { 'content-type': 'application/json', ...headers }).end(v === undefined ? '' : JSON.stringify(v))
  if (process.env.LOG) console.error(req.method, url.pathname)
  if (url.pathname.startsWith('/.well-known/oauth-protected-resource')) return json(200, { resource: `${base}/mcp`, authorization_servers: [base] })
  if (url.pathname.startsWith('/.well-known/oauth-authorization-server'))
    return json(200, {
      issuer: base, authorization_endpoint: `${base}/authorize`, token_endpoint: `${base}/token`, registration_endpoint: `${base}/register`,
      response_types_supported: ['code'], grant_types_supported: ['authorization_code', 'refresh_token'],
      code_challenge_methods_supported: ['S256'], token_endpoint_auth_methods_supported: ['none']
    })
  if (url.pathname === '/register') return json(201, { ...JSON.parse(body), client_id: 'fake-client' })
  if (url.pathname === '/authorize') {
    if (process.env.WAIT) return res.writeHead(200).end('waiting')
    const to = new URL(url.searchParams.get('redirect_uri'))
    if (process.env.DENY) to.searchParams.set('error', 'access_denied')
    else to.searchParams.set('code', 'fake-code')
    to.searchParams.set('state', url.searchParams.get('state') ?? '')
    return res.writeHead(302, { location: to.href }).end()
  }
  if (url.pathname === '/token') {
    const t = `fake-access-${tokens.size + 1}`
    tokens.add(t)
    return json(200, { access_token: t, token_type: 'Bearer', expires_in: 3600, refresh_token: 'fake-refresh' })
  }
  if (url.pathname !== '/mcp') return json(404, { error: 'not found' })
  if (!tokens.has((req.headers.authorization ?? '').replace('Bearer ', '')))
    return json(401, { error: 'Unauthorized' }, { 'www-authenticate': `Bearer resource_metadata="${base}/.well-known/oauth-protected-resource"` })
  if (req.method !== 'POST') return res.writeHead(405).end()
  const m = JSON.parse(body)
  if (m.id === undefined) return res.writeHead(202).end()
  const result =
    m.method === 'initialize' ? { protocolVersion: m.params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: 'fake-oauth', version: '1.0.0' } }
    : m.method === 'tools/list' ? { tools: [{ name: 'small', description: 'x', inputSchema: { type: 'object' } }] }
    : {}
  json(200, { jsonrpc: '2.0', id: m.id, result })
})
server.listen(0, '127.0.0.1', () => console.log(server.address().port))
