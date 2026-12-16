// Mock Telegram Bot API server for e2e tests: records calls, serves injected updates.
// Control endpoints (not part of the Telegram API):
//   POST /control/inject  — queue one update object for the next getUpdates
//   GET  /control/calls   — list of {method, body} calls received so far
//   POST /control/reset   — clear calls and updates
const calls: Array<{ method: string; body: unknown }> = []
let updates: Array<Record<string, unknown>> = []
let nextUpdateId = 1
const stats: Record<string, number> = {}

Bun.serve({
  // Loopback only: the control endpoints are unauthenticated by design.
  hostname: "127.0.0.1",
  port: Number(process.env.MOCK_TG_PORT ?? 4422),
  async fetch(req) {
    const url = new URL(req.url)
    if (url.pathname === "/control/inject") {
      const update = (await req.json()) as Record<string, unknown>
      update.update_id = nextUpdateId++
      updates.push(update)
      return Response.json({ ok: true })
    }
    if (url.pathname === "/control/calls") return Response.json(calls)
    if (url.pathname === "/control/stats") return Response.json(stats)
    if (url.pathname === "/control/reset") {
      calls.length = 0
      updates = []
      return Response.json({ ok: true })
    }
    const method = url.pathname.split("/").pop()!
    stats[method] = (stats[method] ?? 0) + 1
    const body = await req.json().catch(() => ({}))
    if (method === "getUpdates") {
      const found = updates
      updates = []
      return Response.json({ ok: true, result: found })
    }
    calls.push({ method, body })
    if (method === "sendMessage") return Response.json({ ok: true, result: { message_id: calls.length } })
    return Response.json({ ok: true, result: true })
  },
})
console.log("mock telegram ready")
