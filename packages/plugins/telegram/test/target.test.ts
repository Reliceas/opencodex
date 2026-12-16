import { afterAll, beforeEach, expect, test } from "bun:test"
import telegram from "../index"

const port = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response() })
const apiBase = port.url.origin
await port.stop(true)
const mock = Bun.spawn([process.execPath, `${import.meta.dir}/mock-telegram.ts`], {
  env: { ...process.env, MOCK_TG_PORT: new URL(apiBase).port },
  stdout: "pipe",
})
afterAll(async () => {
  mock.kill()
  await mock.exited
})
await mock.stdout.getReader().read()

let cursor = 0
beforeEach(async () => {
  cursor = 0
  await fetch(`${apiBase}/control/reset`, { method: "POST" })
})

async function reply(text?: string) {
  if (text) {
    await fetch(`${apiBase}/control/inject`, {
      method: "POST",
      body: JSON.stringify({ message: { text, chat: { id: 1 } } }),
    })
  }
  const deadline = Date.now() + 4000
  while (Date.now() < deadline) {
    const response = await fetch(`${apiBase}/control/calls`)
    const calls = (await response.json()) as { body: { text: string } }[]
    if (calls[cursor]) return calls[cursor++].body.text
  }
  throw new Error(`Missing Telegram reply for ${text ?? "event"}`)
}

async function start(base = apiBase) {
  const sessions = [{ id: "ses_a" }, { id: "ses_b" }, { id: "ses_child", parentID: "ses_a" }]
  const prompts: { sessionID: string; text: string }[] = []
  const state = { fail: false }
  const events = new TransformStream()
  const writer = events.writable.getWriter()
  const ctx = {
    options: { token: "test", chatId: "1", apiBase: base },
    event: { subscribe: () => events.readable },
    session: {
      async list() {
        if (state.fail) throw new Error("offline")
        return { data: sessions }
      },
      async get(input: { sessionID: string }) {
        return sessions.find((item) => item.id === input.sessionID)
      },
      async prompt(input: (typeof prompts)[number]) {
        prompts.push(input)
      },
    },
  }
  const stop = await telegram.setup(ctx as unknown as Parameters<typeof telegram.setup>[0])
  return {
    sessions,
    prompts,
    state,
    emit: (type: string, sessionID: string) =>
      writer.write({ type, data: { sessionID, id: "per_test", action: "read", resources: [] } }),
    async [Symbol.asyncDispose]() {
      await stop?.()
      await writer.close()
    },
  }
}

test("status numbers roots and marks the fallback and direct selection", async () => {
  await using bot = await start()
  const status = await reply("/status")
  expect(status).toMatch(/1\..*ses_a.*🎯\n2\..*ses_b/)
  expect(status).not.toContain("ses_child")
  await reply("/use ses_b")
  expect(await reply("/status")).toMatch(/2\..*ses_b.*🎯/)
  await reply("hello")
  expect(bot.prompts).toEqual([{ sessionID: "ses_b", text: "hello" }])
})

test("use resolves the displayed number even after reordering", async () => {
  await using bot = await start()
  await reply("/status")
  bot.sessions.unshift(bot.sessions.splice(1, 1)[0])
  await reply("/use 2")
  await reply("continue")
  expect(bot.prompts).toEqual([{ sessionID: "ses_b", text: "continue" }])
})

test("numeric selection follows the displayed catalog after activity elsewhere", async () => {
  await using first = await start()
  await using other = await start()
  other.sessions.splice(0, other.sessions.length, { id: "ses_other" })
  await reply("/status")
  await other.emit("session.execution.succeeded", "ses_other")
  await reply()
  await reply("/use 1")
  await reply("continue")
  expect(first.prompts).toEqual([{ sessionID: "ses_a", text: "continue" }])
  expect(other.prompts).toHaveLength(0)
})

test("unloading the snapshot owner invalidates numbers even for overlapping IDs", async () => {
  await using remaining = await start()
  {
    await using owner = await start()
    await owner.emit("session.execution.succeeded", "ses_a")
    await reply()
    await reply("/status")
    await reply("/help")
  }
  expect(await reply("/use 2")).toContain("/status")
  await reply("continue")
  expect(remaining.prompts).toEqual([{ sessionID: "ses_a", text: "continue" }])
})

test("an undelivered empty status preserves the last visible numbering", async () => {
  await using proxy = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      const path = new URL(request.url).pathname
      const body = await request.text()
      const response = await fetch(apiBase + path, { method: "POST", body })
      if (!path.endsWith("/sendMessage") || !body.includes("No sessions yet")) return response
      await response.text()
      return Response.json({ ok: false, description: "delivery failed" })
    },
  })
  await using bot = await start(proxy.url.origin)
  await reply("/status")
  const saved = bot.sessions.splice(0)
  expect(await reply("/status")).toContain("No sessions yet")
  bot.sessions.push(...saved)
  await reply("/use 2")
  await reply("continue")
  expect(bot.prompts[0].sessionID).toBe("ses_b")
})

test("missing snapshot, bad numbers, child and stale IDs preserve selection", async () => {
  await using bot = await start()
  await reply("/use ses_a")
  expect(await reply("/use 1")).toContain("/status")
  await reply("/status")
  expect(await reply("/use 3")).toContain("out of range")
  expect(await reply("/use ses_child")).toContain("root")
  bot.sessions.splice(1, 1)
  expect(await reply("/use 2")).toContain("not found")
  expect(await reply("/use ses_b")).toContain("not found")
  await reply("hello")
  expect(bot.prompts[0].sessionID).toBe("ses_a")
})

test("selection survives its workspace unloading instead of falling back silently", async () => {
  await using remaining = await start()
  remaining.sessions.splice(0, remaining.sessions.length, { id: "ses_other" }, { id: "ses_a" })
  {
    await using owner = await start()
    await owner.emit("session.execution.succeeded", "ses_a")
    await reply()
    await reply("/use ses_a")
  }
  await reply("continue")
  expect(remaining.prompts).toEqual([{ sessionID: "ses_a", text: "continue" }])
})

test("deleting the selected session resets targeting and notifies the owner", async () => {
  await using bot = await start()
  await reply("/use ses_b")
  bot.sessions.splice(1, 1)
  await bot.emit("session.deleted", "ses_b")
  expect(await reply()).toContain("was deleted")
  await reply("hello")
  expect(bot.prompts).toEqual([{ sessionID: "ses_a", text: "hello" }])
})

for (const type of ["permission.asked", "session.execution.succeeded"]) {
  test(`${type} adopts a root but ignores child activity`, async () => {
    await using bot = await start()
    await bot.emit(type, "ses_b")
    await reply()
    await bot.emit(type, "ses_child")
    if (type === "permission.asked") await reply()
    await reply("hello")
    expect(bot.prompts[0].sessionID).toBe("ses_b")
  })

  test(`${type} cannot override explicit selection across locations`, async () => {
    await using bot = await start()
    await using other = await start()
    await reply("/use ses_b")
    await bot.emit(type, "ses_a")
    await reply()
    await other.emit(type, "ses_a")
    await reply()
    await reply("hello")
    expect(bot.prompts).toEqual([{ sessionID: "ses_b", text: "hello" }])
    expect(other.prompts).toHaveLength(0)
  })
}

test("listing failures differ from an empty list for status and prompt fallback", async () => {
  await using bot = await start()
  bot.sessions.length = 0
  expect(await reply("/status")).toContain("No sessions")
  bot.state.fail = true
  expect(await reply("/status")).toContain("Could not list")
  expect(await reply("hello")).toContain("Could not list")
})
