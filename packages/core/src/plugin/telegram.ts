export * as TelegramPlugin from "./telegram.js"

import { fromPromise } from "@opencode/plugin/promise/adapter"
import Telegram from "@opencode/plugin-telegram"

// Bundled in OpenCodex: the Telegram remote control plugin is always loaded.
// It stays inactive until TELEGRAM_BOT_TOKEN (or the plugin's token option) is set.
export const Plugin = fromPromise(Telegram)
