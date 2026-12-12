// Worker and Durable Object share only a dedicated alarm key with Ziipa.
const encoder = new TextEncoder()
const response = status => new Response(null, { status, headers: { "Cache-Control": "no-store" } })
const timestamp = () => Math.floor(Date.now() / 1000)

async function sign(key, action, stamp, due) {
  const secret = await crypto.subtle.importKey("raw", encoder.encode(key),
    { name: "HMAC", hash: "SHA-256" }, false, ["sign"])
  const bytes = await crypto.subtle.sign("HMAC", secret,
    encoder.encode(`ziipa-automation-v1\n${action}\n${stamp}\n${due}`))
  return Array.from(new Uint8Array(bytes), n => n.toString(16).padStart(2, "0")).join("")
}

export default {
  async fetch(request, env) {
    const { pathname, search } = new URL(request.url)
    const stamp = request.headers.get("X-Ziipa-Time") ?? ""
    const due = request.headers.get("X-Ziipa-Due") ?? ""
    const proof = request.headers.get("X-Ziipa-Signature") ?? ""
    if (request.method !== "POST" || pathname !== "/arm" || search ||
        !/^[A-Za-z0-9_-]{43,128}$/.test(env.ZIIPA_ALARM_SECRET ?? "") ||
        !/^\d{10}$/.test(stamp) || !/^\d{10}$/.test(due) ||
        Math.abs(timestamp() - Number(stamp)) > 120 ||
        Number(due) - Number(stamp) < 60 || Number(due) - Number(stamp) > 3600 ||
        !/^[a-f0-9]{64}$/.test(proof)) return response(404)
    const expected = await sign(env.ZIIPA_ALARM_SECRET, "arm", stamp, due)
    if (!crypto.subtle.timingSafeEqual(encoder.encode(expected), encoder.encode(proof))) return response(404)
    const id = env.CLOCK.idFromName("ziipa-production")
    return env.CLOCK.get(id).fetch("https://clock.internal/" + due)
  },
}

export class Clock {
  constructor(state, env) {
    this.state = state
    this.env = env
  }

  async fetch(request) {
    const when = Number(new URL(request.url).pathname.slice(1)) * 1000
    await this.state.blockConcurrencyWhile(async () => {
      const current = await this.state.storage.getAlarm()
      if (current === null || when < current) await this.state.storage.setAlarm(when)
    })
    return response(204)
  }

  async alarm() {
    // If the origin stays awake and has no new deadline, reconcile the
    // durable queues hourly. A workflow deadline may always move this earlier.
    await this.state.storage.setAlarm(Date.now() + 3600000)
    const stamp = timestamp()
    const proof = await sign(this.env.ZIIPA_ALARM_SECRET, "wake", stamp, 0)
    const result = await fetch("https://api.ziipa.com/internal/automation/wake", {
      method: "POST", redirect: "error", signal: AbortSignal.timeout(90000),
      headers: { "X-Ziipa-Time": String(stamp), "X-Ziipa-Signature": proof },
    })
    if (result.status === 404) {
      await this.state.storage.deleteAlarm()
      return
    }
    if (result.status !== 204) throw new Error("Ziipa scheduler unavailable")
  }
}
