import { Plugin } from "@opencode/plugin"

/**
 * OpenCodex Telegram remote control.
 *
 * - Permission prompts arrive in Telegram with inline Allow / Always / Reject buttons.
 * - A message arrives when a session finishes its turn.
 * - Plain text sent to the bot is forwarded as a prompt to the most recent session,
 *   so the agent can be steered from a phone.
 *
 * Options: `token` (or TELEGRAM_BOT_TOKEN), `chatId` (or TELEGRAM_CHAT_ID).
 * With no chatId, the first chat that messages the bot is adopted as the owner.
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

export default Plugin.define({
  id: "opencodex.telegram",
  async setup(ctx) {
    const token = stringOption(ctx.options.token) ?? process.env.TELEGRAM_BOT_TOKEN
    if (!token) return
    let ownerChat = stringOption(ctx.options.chatId) ?? process.env.TELEGRAM_CHAT_ID
    const silent = ctx.options.silent !== false

    const controller = new AbortController()
    const pending = new Map<string, PendingPermission>()
    const byRequest = new Map<string, string>()
    let counter = 0
    // The session a plain Telegram text prompt goes to: the last one that was active.
    let lastActiveSession: string | undefined

    async function api<T = unknown>(method: string, body: Record<string, unknown>): Promise<T> {
      const response = await fetch(`https://api.telegram.org/bot${token}/${method}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
        signal: controller.signal,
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

    async function sessionTitle(sessionID: string) {
      try {
        const session = await ctx.session.get({ sessionID })
        return session.title ?? undefined
      } catch {
        return undefined
      }
    }

    async function notifyPermission(request: {
      id: string
      sessionID: string
      action: string
      resources: ReadonlyArray<string>
      message?: string
    }) {
      lastActiveSession = request.sessionID
      const key = `p${++counter}`
      const entry: PendingPermission = {
        sessionID: request.sessionID,
        requestID: request.id,
        action: request.action,
      }
      pending.set(key, entry)
      byRequest.set(request.id, key)
      const title = await sessionTitle(request.sessionID)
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
            { text: "✅ Once", callback_data: `${key}:once` },
            { text: "🔁 Always", callback_data: `${key}:always` },
            { text: "❌ Reject", callback_data: `${key}:reject` },
          ],
        ],
      )
      if (messageID) entry.messageID = messageID
    }

    async function decide(key: string, decision: "once" | "always" | "reject", callbackID: string) {
      const entry = pending.get(key)
      const labels = { once: "✅ allowed once", always: "🔁 always allowed", reject: "❌ rejected" }
      if (!entry) {
        await api("answerCallbackQuery", { callback_query_id: callbackID, text: "Request no longer pending" }).catch(
          () => {},
        )
        return
      }
      try {
        await ctx.permission.reply({ sessionID: entry.sessionID, requestID: entry.requestID, decision })
        await api("answerCallbackQuery", { callback_query_id: callbackID, text: labels[decision] }).catch(() => {})
        if (entry.messageID)
          await edit(
            entry.messageID,
            `🔐 <code>${escapeHtml(entry.action)}</code> — <b>${labels[decision]}</b> via Telegram`,
          )
      } catch {
        await api("answerCallbackQuery", { callback_query_id: callbackID, text: "Reply failed" }).catch(() => {})
        return
      }
      pending.delete(key)
      byRequest.delete(entry.requestID)
    }

    async function answerText(text: string, chatID: number) {
      // Adopt the first chat that talks to the bot when no owner is configured.
      if (!ownerChat) {
        ownerChat = String(chatID)
        await send(
          "👋 <b>OpenCodex connected.</b> This chat is now the owner. Send text to prompt the agent, /status for sessions.",
        )
        return
      }
      if (String(chatID) !== ownerChat) return

      if (text === "/status") {
        const sessions = await ctx.session
          .list({ parentID: null })
          .then((result) => result.data)
          .catch(() => [])
        if (sessions.length === 0) {
          await send("No sessions yet.")
          return
        }
        const lines = sessions
          .slice(0, 10)
          .map((session) => `• <b>${escapeHtml(session.title ?? session.id)}</b> <code>${escapeHtml(session.id)}</code>`)
        await send(`📋 <b>Sessions</b>\n${lines.join("\n")}`)
        return
      }
      if (text.startsWith("/use ")) {
        lastActiveSession = text.slice(5).trim()
        await send(`🎯 Prompts now go to <code>${escapeHtml(lastActiveSession)}</code>`)
        return
      }
      if (text.startsWith("/")) {
        await send("Commands: /status, /use &lt;sessionID&gt;, or plain text to prompt the current session.")
        return
      }

      const target = lastActiveSession ?? (await latestSession())
      if (!target) {
        await send("No session to prompt yet — start one in OpenCodex first.")
        return
      }
      try {
        await ctx.session.prompt({ sessionID: target, text })
        lastActiveSession = target
        await send(`📨 Sent to <code>${escapeHtml(target)}</code>`)
      } catch (error) {
        await send(`⚠️ Prompt failed: ${escapeHtml(String(error))}`)
      }
    }

    async function latestSession() {
      const sessions = await ctx.session
        .list({ parentID: null })
        .then((result) => result.data)
        .catch(() => [])
      return sessions[0]?.id
    }

    async function poll() {
      let offset = 0
      while (!controller.signal.aborted) {
        try {
          const updates = await api<TelegramUpdate[]>("getUpdates", {
            offset,
            timeout: 25,
            allowed_updates: ["message", "callback_query"],
          })
          for (const update of updates) {
            offset = update.update_id + 1
            if (update.message?.text) void answerText(update.message.text, update.message.chat.id)
            if (update.callback_query?.data) {
              const [key, decision] = update.callback_query.data.split(":")
              if (decision === "once" || decision === "always" || decision === "reject")
                void decide(key, decision, update.callback_query.id)
            }
          }
        } catch {
          if (controller.signal.aborted) return
          await new Promise((resolve) => setTimeout(resolve, 5_000))
        }
      }
    }

    async function events() {
      for await (const event of ctx.event.subscribe({
        types: ["permission.asked", "permission.replied", "session.execution.succeeded"],
      })) {
        if (controller.signal.aborted) return
        if (event.type === "permission.asked") {
          void notifyPermission(event.data)
        }
        if (event.type === "permission.replied") {
          // Answered elsewhere (the TUI): close out the Telegram buttons so they don't look live.
          const key = byRequest.get(event.data.requestID)
          const entry = key && pending.get(key)
          if (key && entry) {
            pending.delete(key)
            byRequest.delete(event.data.requestID)
            if (entry.messageID)
              void edit(
                entry.messageID,
                `🔐 <code>${escapeHtml(entry.action)}</code> — answered in terminal (${escapeHtml(event.data.reply)})`,
              )
          }
        }
        if (event.type === "session.execution.succeeded") {
          lastActiveSession = event.data.sessionID
          const title = await sessionTitle(event.data.sessionID)
          const session = await ctx.session.get({ sessionID: event.data.sessionID }).catch(() => undefined)
          if (session?.parentID) continue
          void send(
            `✅ <b>Turn finished</b>${title ? `: <b>${escapeHtml(title)}</b>` : ""}\nReply with text to continue the session.`,
          )
        }
      }
    }

    void poll()
    void events()
    return () => controller.abort()
  },
})

function stringOption(value: unknown) {
  return typeof value === "string" && value.trim() ? value.trim() : undefined
}
