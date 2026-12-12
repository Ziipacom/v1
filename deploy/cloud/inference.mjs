// Only the Ziipa backend holds the bearer. This Worker has no tools, database,
// storage credentials, external model URL, or fallback to a paid provider.
const model = "llama-3.3-70b-instruct-fp8-fast"
const bindingModel = "@cf/meta/" + model
const encoder = new TextEncoder()
const bytes = text => encoder.encode(text).byteLength
const object = x => x !== null && typeof x === "object" && !Array.isArray(x)
const respond = (status, payload = {}) => Response.json(payload, {
  status, headers: { "Cache-Control": "private, no-store", "X-Content-Type-Options": "nosniff" },
})
let readyUntil = 0
let unavailableUntil = 0

function validFormat(schema) {
  if (!object(schema) || bytes(JSON.stringify(schema)) > 12000) return false
  if (schema.type !== "object" && !(Array.isArray(schema.oneOf) &&
    schema.oneOf.length > 0 && schema.oneOf.length <= 8 &&
    schema.oneOf.every(s => object(s) && s.type === "object"))) return false
  const stack = [[schema, 0]]
  let visited = 0
  while (stack.length) {
    const [item, depth] = stack.pop()
    if (++visited > 800 || depth > 16) return false
    if (!item || typeof item !== "object") continue
    for (const [key, value] of Object.entries(item)) {
      if (["$ref", "$dynamicRef", "$recursiveRef", "$id", "$schema"].includes(key)) return false
      stack.push([value, depth + 1])
    }
  }
  return true
}

function validMessages(messages) {
  let size = 0
  return Array.isArray(messages) && messages.length > 0 && messages.length <= 12 &&
    messages.every(m => object(m) && Object.keys(m).length === 2 &&
      ["system", "user", "assistant"].includes(m.role) &&
      typeof m.content === "string" && m.content.length > 0 && m.content.length <= 12000 &&
      (size += bytes(m.content)) <= 16000)
}

async function authorized(request, secret) {
  if (!/^[A-Za-z0-9_-]{32,256}$/.test(secret ?? "")) return false
  const provided = request.headers.get("Authorization") ?? ""
  if (!/^Bearer [A-Za-z0-9_-]{32,256}$/.test(provided)) return false
  const hash = v => crypto.subtle.digest("SHA-256", encoder.encode(v))
  const [expected, actual] = await Promise.all([hash("Bearer " + secret), hash(provided)])
  return crypto.subtle.timingSafeEqual(actual, expected)
}

export default {
  async fetch(request, env) {
    const { pathname, search } = new URL(request.url)
    if (request.method === "GET" && pathname === "/livez" && !search)
      return respond(200, { status: "live" })
    if (!await authorized(request, env.ZIIPA_INFERENCE_KEY)) return respond(401)
    if (search) return respond(400)
    const health = pathname === "/v1/health" && request.method === "GET"
    if (!health && (pathname !== "/v1/chat" || request.method !== "POST")) return respond(404)
    if (!env.AI || !env.LIMIT || Date.now() < unavailableUntil) return respond(503)
    if (health) {
      try {
        if (Date.now() >= readyUntil) {
          const matches = await env.AI.models({ search: model })
          if (!matches.some(item => item.name === bindingModel)) return respond(503)
          readyUntil = Date.now() + 60000
        }
        return respond(200, { available: true, model })
      } catch { return respond(503) }
    }
    if (request.headers.get("Content-Type")?.split(";")[0].trim() !== "application/json") return respond(415)
    const length = Number(request.headers.get("Content-Length"))
    if (!Number.isInteger(length) || length < 1 || length > 32768 || request.headers.has("Content-Encoding"))
      return respond(413)
    let body
    try {
      const data = await request.arrayBuffer()
      if (data.byteLength !== length) return respond(400)
      body = JSON.parse(new TextDecoder("utf-8", {fatal: true}).decode(data))
      if (!object(body) || Object.keys(body).length !== 2 ||
          !validMessages(body.messages) || !validFormat(body.format)) return respond(422)
    } catch { return respond(400) }
    try {
      if (!(await env.LIMIT.limit({key: "ziipa"})).success) return respond(429)
      const { response } = await env.AI.run(bindingModel, {
        messages: body.messages, temperature: 0.2, max_tokens: 650, stream: false,
        response_format: { type: "json_schema", json_schema: body.format },
      })
      const result = typeof response === "string" ? JSON.parse(response) : response
      if (!object(result) || bytes(JSON.stringify(result)) > 16000) return respond(502)
      // Ziipa validates the result against the requested schema, the owner's
      // current grants, and the target immediately before execution.
      readyUntil = Date.now() + 60000
      return respond(200, { result, model })
    } catch {
      unavailableUntil = Date.now() + 30000
      readyUntil = 0
      return respond(503)
    }
  },
}
