import { Plugin } from "@opencode/plugin"

/**
 * OpenCodex Telegram remote control.
 *
 * - Permission prompts arrive in Telegram with inline Allow / Always / Reject buttons.
 * - A message arrives when a session finishes its turn.
 * - Plain text goes to the selected root session or, by default, the most recent one,
 *   so the agent can be steered from a phone.
 *
 * Options: `token` (or TELEGRAM_BOT_TOKEN), `chatId` (or TELEGRAM_CHAT_ID).
 * With no chatId, the first chat that messages the bot is adopted as the owner and
 * persisted in plugin storage, so a restart does not let a different chat adopt the bot.
 *
 * Known limitation: one bot token can only be long-polled by one process — running two
 * OpenCodex servers with the same token makes them steal each other's updates.
 */

interface PendingPermission {
  readonly sessionID: string
  readonly requestID: string
  readonly action: string
  messageID?: number
}

interface TelegramUpdate {
  readonly update_id: number
  readonly message?: {
    readonly text?: string
    readonly chat: { readonly id: number }
  }
  readonly callback_query?: {
    readonly id: string
    readonly data?: string
    readonly message?: { readonly message_id: number }
  }
}

const MAX_PENDING = 100
const STORAGE_KEY = "ownerChat"

export default Plugin.define({
  id: "opencodex.telegram",
  async setup(ctx) {
    const token = stringOption(ctx.options.token) ?? process.env.TELEGRAM_BOT_TOKEN
    if (!token) return
    // Overridable for tests; production traffic goes to api.telegram.org.
    const apiBase = (
      stringOption(ctx.options.apiBase) ??
      process.env.TELEGRAM_API_BASE ??
      "https://api.telegram.org"
    ).replace(/\/+$/, "")
    let ownerChat =
      stringOption(ctx.options.chatId) ??
      process.env.TELEGRAM_CHAT_ID ??
      (await ctx.storage.get(STORAGE_KEY).then((value) => stringOption(value), () => undefined))
    const silent = ctx.options.silent !== false

    const controller = new AbortController()
    // Keyed by request ID: callback data carries it, so a stale button after a restart
    // can never match a different pending request.
    const pending = new Map<string, PendingPermission>()
    let recent: string | undefined
    const key = `${apiBase}|${token}`
    const shared: SharedPoller = pollers.get(key) ?? {
      instances: new Set(),
      abort: new AbortController(),
      started: false,
    }

    function adopt(id: string) {
      if (shared.selected || controller.signal.aborted) return
      recent = id
      shared.lastActive = instance
    }

    async function api<T = unknown>(method: string, body: Record<string, unknown>, signal?: AbortSignal): Promise<T> {
      const response = await fetch(`${apiBase}/bot${token}/${method}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
        signal: signal ?? controller.signal,
      })
      const result = (await response.json()) as { ok: boolean; result: T; description?: string }
      if (!result.ok) throw new Error(`telegram ${method}: ${result.description ?? response.status}`)
      return result.result
    }

    async function send(
      text: string,
      keyboard?: ReadonlyArray<ReadonlyArray<{ text: string; callback_data: string }>>,
    ) {
      if (!ownerChat) return undefined
      try {
        const message = await api<{ message_id: number }>("sendMessage", {
          chat_id: ownerChat,
          text,
          parse_mode: "HTML",
          disable_notification: silent,
          ...(keyboard ? { reply_markup: { inline_keyboard: keyboard } } : {}),
        })
        return message.message_id
      } catch {
        return undefined
      }
    }

    async function edit(messageID: number, text: string) {
      if (!ownerChat) return
      await api("editMessageText", {
        chat_id: ownerChat,
        message_id: messageID,
        text,
        parse_mode: "HTML",
      }).catch(() => {})
    }

    function escapeHtml(text: string) {
      return text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")
    }

    async function sessionGet(sessionID: string) {
      return ctx.session.get({ sessionID }).catch(() => undefined)
    }

    async function rootSessions() {
      return ctx.session
        .list({ parentID: null, order: "desc" })
        .then((value) => value.data.filter((session) => !session.parentID))
        .catch(() => undefined)
    }

    function trackPermission(entry: PendingPermission) {
      pending.set(entry.requestID, entry)
      // Evict the oldest entries when nobody answers, so a long-running server doesn't grow the map.
      if (pending.size > MAX_PENDING) {
        const oldest = pending.keys().next().value
        if (oldest) pending.delete(oldest)
      }
    }

    async function notifyPermission(request: {
      id: string
      sessionID: string
      action: string
      resources: ReadonlyArray<string>
      message?: string
    }) {
      const entry: PendingPermission = {
        sessionID: request.sessionID,
        requestID: request.id,
        action: request.action,
      }
      trackPermission(entry)
      const session = await sessionGet(request.sessionID)
      if (session && !session.parentID) adopt(session.id)
      const title = session?.title
      const resources = request.resources
        .slice(0, 5)
        .map((item) => `<code>${escapeHtml(item)}</code>`)
        .join("\n")
      const messageID = await send(
        [
          `🔐 <b>Permission request</b>${title ? ` in <b>${escapeHtml(title)}</b>` : ""}`,
          `Action: <code>${escapeHtml(request.action)}</code>`,
          resources,
          request.message ? escapeHtml(request.message) : undefined,
        ]
          .filter(Boolean)
          .join("\n"),
        [
          [
            { text: "✅ Once", callback_data: `${request.id}:once` },
            { text: "🔁 Always", callback_data: `${request.id}:always` },
            { text: "❌ Reject", callback_data: `${request.id}:reject` },
          ],
        ],
      )
      if (messageID && pending.get(request.id) === entry) entry.messageID = messageID
    }

    async function decide(requestID: string, decision: "once" | "always" | "reject", callbackID: string) {
      const entry = pending.get(requestID)
      const labels = { once: "✅ allowed once", always: "🔁 always allowed", reject: "❌ rejected" }
      if (!entry) {
        await api("answerCallbackQuery", { callback_query_id: callbackID, text: "Request no longer pending" }).catch(
          () => {},
        )
        return
      }
      // Remove before replying: the `permission.replied` event from our own reply must not
      // find the entry and overwrite the "via Telegram" edit.
      pending.delete(requestID)
      try {
        await ctx.permission.reply({ sessionID: entry.sessionID, requestID: entry.requestID, decision })
      } catch {
        trackPermission(entry)
        await api("answerCallbackQuery", { callback_query_id: callbackID, text: "Reply failed" }).catch(() => {})
        return
      }
      await api("answerCallbackQuery", { callback_query_id: callbackID, text: labels[decision] }).catch(() => {})
      if (entry.messageID)
        await edit(entry.messageID, `🔐 <code>${escapeHtml(entry.action)}</code> — <b>${labels[decision]}</b> via Telegram`)
    }

    async function answerText(text: string, chatID: number) {
      // Adopt the first chat that talks to the bot when no owner is configured, and persist
      // the adoption so a restart can't re-adopt a different chat.
      if (!ownerChat) {
        ownerChat = String(chatID)
        await ctx.storage.set(STORAGE_KEY, ownerChat).catch(() => {})
        await send(
          "👋 <b>OpenCodex connected.</b> This chat is now the owner. Send text to prompt the agent, /status for sessions.",
        )
        return
      }
      if (String(chatID) !== ownerChat) return

      if (text === "/status") {
        const sessions = (await rootSessions())?.slice(0, 10)
        if (!sessions) {
          await send("⚠️ Could not list sessions. Try /status again.")
          return
        }
        const target = shared.selected?.id ?? recent ?? sessions[0]?.id
        const lines = sessions.map(
          (session, index) =>
            `${index + 1}. <b>${escapeHtml(session.title ?? session.id)}</b> <code>${escapeHtml(session.id)}</code>${session.id === target ? " 🎯" : ""}`,
        )
        if (target && !sessions.some((session) => session.id === target))
          lines.push(`🎯 Current: <code>${escapeHtml(target)}</code>`)
        const sent = await send(
          sessions.length === 0
            ? "No sessions yet."
            : `📋 <b>Sessions</b>\n${lines.join("\n")}\nSelect with /use N or /use &lt;sessionID&gt;.`,
        )
        // A failed refresh preserves the numbering still visible in chat.
        if (sent && !controller.signal.aborted) shared.snapshot = { instance, ids: sessions.map((session) => session.id) }
        return
      }
      if (text === "/use" || text.startsWith("/use ")) {
        const input = text.slice(4).trim()
        if (!input) {
          await send("Specify a session ID or number from /status.")
          return
        }
        const id = /^\d+$/.test(input) ? shared.snapshot?.ids[Number(input) - 1] : input
        if (!id) {
          await send(
            shared.snapshot ? "Session number out of range. Check /status." : "Run /status first to select by number.",
          )
          return
        }
        const session = await sessionGet(id)
        if (!session || session.parentID) {
          await send(session ? "Select a root session from /status." : "Session not found or unavailable. Refresh /status.")
          return
        }
        if (controller.signal.aborted) return
        shared.selected = { instance, id }
        await send(`🎯 Prompts now go to <code>${escapeHtml(id)}</code>`)
        return
      }
      if (text.startsWith("/")) {
        await send("Commands: /status, /use N, /use &lt;sessionID&gt;, or plain text to prompt the current session.")
        return
      }

      const current = shared.selected?.id ?? recent
      const sessions = current ? [] : await rootSessions()
      if (!sessions) {
        await send("⚠️ Could not list sessions. Try /status again.")
        return
      }
      const target = current ?? sessions[0]?.id
      if (!target) {
        await send("No session to prompt yet — start one in OpenCodex first.")
        return
      }
      try {
        await ctx.session.prompt({ sessionID: target, text })
        recent ??= target
        await send(`📨 Sent to <code>${escapeHtml(target)}</code>`)
      } catch (error) {
        await send(`⚠️ Prompt failed: ${escapeHtml(String(error))}`)
      }
    }


    // The subscription can end when the server stream errors or reconnects; keep resubscribing
    // until the plugin unloads, or notifications silently die.
    async function events() {
      while (!controller.signal.aborted) {
        try {
          for await (const event of ctx.event.subscribe({
            types: [
              "permission.asked",
              "permission.replied",
              "session.execution.succeeded",
              "session.deleted",
            ],
          })) {
            if (controller.signal.aborted) return
            if (event.type === "session.deleted") {
              if (recent === event.data.sessionID) recent = undefined
              if (shared.selected?.id === event.data.sessionID) {
                shared.selected = undefined
                void send(
                  `⚠️ Selected session <code>${escapeHtml(event.data.sessionID)}</code> was deleted. Prompts now use the latest session; use /status to choose another one.`,
                )
              }
              continue
            }
            if (event.type === "permission.asked") {
              void notifyPermission(event.data)
            }
            if (event.type === "permission.replied") {
              // Answered elsewhere (the TUI): close out the Telegram buttons so they don't look live.
              const entry = pending.get(event.data.requestID)
              if (entry) {
                pending.delete(event.data.requestID)
                if (entry.messageID)
                  void edit(
                    entry.messageID,
                    `🔐 <code>${escapeHtml(entry.action)}</code> — answered in terminal (${escapeHtml(event.data.reply)})`,
                  )
              }
            }
            if (event.type === "session.execution.succeeded") {
              const session = await sessionGet(event.data.sessionID)
              if (!session || session.parentID) continue
              adopt(session.id)
              const hint = shared.selected && shared.selected.id !== session.id
                ? "Check /status to switch sessions."
                : "Reply with text to continue the session."
              void send(
                `✅ <b>Turn finished</b>${session.title ? `: <b>${escapeHtml(session.title)}</b>` : ""}\n${hint}`,
              )
            }
          }
        } catch {
          if (controller.signal.aborted) return
        }
        if (!controller.signal.aborted) await new Promise((resolve) => setTimeout(resolve, 2_000))
      }
    }

    // One bot token can only be long-polled by a single consumer, and a server can host
    // several locations — each running its own instance of this plugin. Polling is shared
    // per token across the process and updates fan out to every instance: button callbacks
    // are claimed by the instance holding that pending request, and only one instance answers text.
    const instance: TelegramInstance = {
      aborted: () => controller.signal.aborted,
      owns: (requestID) => pending.has(requestID),
      message: answerText,
      callback: (data, callbackID) => {
        const [requestID, decision] = data.split(":")
        if (!requestID.startsWith("per_")) return
        if (decision !== "once" && decision !== "always" && decision !== "reject") return
        if (!pending.has(requestID)) return
        void decide(requestID, decision, callbackID)
      },
      staleCallback: (callbackID) => {
        void api("answerCallbackQuery", { callback_query_id: callbackID, text: "Request no longer pending" }).catch(
          () => {},
        )
      },
    }
    shared.instances.add(instance)
    if (!shared.started) {
      pollers.set(key, shared)
      shared.started = true
      // Use the poller's own signal, not this instance's: the instance that started polling
      // can unload while others stay active, and polling must outlive it.
      void pollShared(shared, (body) => api<TelegramUpdate[]>("getUpdates", body, shared.abort.signal))
    }
    void events()
    return () => {
      controller.abort()
      shared.instances.delete(instance)
      if (shared.selected?.instance === instance) shared.selected = { id: shared.selected.id }
      if (shared.snapshot?.instance === instance) shared.snapshot = undefined
      if (shared.lastActive === instance) shared.lastActive = undefined
      if (shared.instances.size === 0) {
        shared.abort.abort()
        pollers.delete(key)
      }
    }
  },
})

interface TelegramInstance {
  readonly aborted: () => boolean
  readonly owns: (requestID: string) => boolean
  readonly message: (text: string, chatID: number) => Promise<void>
  readonly callback: (data: string, callbackID: string) => void
  readonly staleCallback: (callbackID: string) => void
}

interface SharedPoller {
  readonly instances: Set<TelegramInstance>
  readonly abort: AbortController
  started: boolean
  lastActive?: TelegramInstance
  selected?: { instance?: TelegramInstance; id: string }
  snapshot?: { instance: TelegramInstance; ids: string[] }
}

const pollers = new Map<string, SharedPoller>()

async function pollShared(
  shared: SharedPoller,
  getUpdates: (body: Record<string, unknown>) => Promise<TelegramUpdate[]>,
) {
  let offset = 0
  while (!shared.abort.signal.aborted) {
    try {
      const updates = await getUpdates({
        offset,
        timeout: 25,
        allowed_updates: ["message", "callback_query"],
      })
      for (const update of updates) {
        offset = update.update_id + 1
        const live = [...shared.instances].filter((instance) => !instance.aborted())
        const primary = live[0]
        if (!primary) break
        // Finish validating /use before dispatching a subsequent prompt in the same batch.
        if (update.message?.text) {
          const owner = /^\/use \s*\d+\s*$/.test(update.message.text) ? shared.snapshot?.instance : undefined
          const selected = shared.selected?.instance
          const target =
            owner ?? (selected && live.includes(selected) ? selected : undefined) ?? shared.lastActive ?? primary
          await target.message(update.message.text, update.message.chat.id)
        }
        const callback = update.callback_query
        if (callback?.data) {
          const requestID = callback.data.split(":")[0]
          const owner = live.find((instance) => instance.owns(requestID))
          if (!owner) primary.staleCallback(callback.id)
          owner?.callback(callback.data, callback.id)
        }
      }
    } catch {
      if (shared.abort.signal.aborted) return
      await new Promise((resolve) => setTimeout(resolve, 5_000))
    }
  }
}

function stringOption(value: unknown) {
  return typeof value === "string" && value.trim() ? value.trim() : undefined
}
