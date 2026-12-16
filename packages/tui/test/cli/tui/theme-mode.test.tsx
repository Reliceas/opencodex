/** @jsxImportSource @opentui/solid */
import { testRender } from "@opentui/solid"
import { expect, test } from "bun:test"
import { RGBA } from "@opentui/core"
import { createTuiResolvedConfig } from "../../fixture/tui-runtime"
import { getOpenCodeClassicTheme } from "../../../src/theme"
import opencodeSource from "../../../src/theme/assets/opencode.json" with { type: "json" }
import type { ThemeV1Json } from "@opencode/theme/tui/v1"
import { ConfigProvider } from "../../../src/config"
import { ThemeContextProvider, ThemeProvider, type ThemeError, useTheme, useThemes } from "../../../src/context/theme"
import { until } from "../../fixture/turn"

const wait = until

test("uses an available mode while retaining the pinned preference", async () => {
  const opencodeV1 = opencodeSource as ThemeV1Json
  const lightOnly = structuredClone(opencodeV1)
  lightOnly.theme.background = "#eeeeee"
  lightOnly.theme.text = "#111111"
  const dual = structuredClone(opencodeV1)
  dual.theme.background = { light: "#eeeeee", dark: "#111111" }
  dual.theme.text = { light: "#111111", dark: "#eeeeee" }
  const darkOnly = structuredClone(opencodeV1)
  darkOnly.theme.background = "#111111"
  darkOnly.theme.text = "#eeeeee"
  const native = {
    base: { ...getOpenCodeClassicTheme().base, text: { ...getOpenCodeClassicTheme().base.text, base: "#abcdef" } },
    dark: { hue: getOpenCodeClassicTheme().dark.hue },
  } as const
  let themes: ReturnType<typeof useThemes> | undefined

  function Probe() {
    const value = useThemes()
    themes = value
    return <text>{value.mode()}</text>
  }

  function current() {
    if (!themes) throw new Error("Theme provider is not mounted")
    return themes
  }

  const app = await testRender(
    () => (
      <ConfigProvider config={createTuiResolvedConfig({ theme: { name: "light-only", mode: "dark" } })}>
        <ThemeProvider
          mode="dark"
          source={{ discover: () => Promise.resolve({ "light-only": lightOnly, "dark-only": darkOnly, dual, native }) }}
        >
          <Probe />
        </ThemeProvider>
      </ConfigProvider>
    ),
    { width: 20, height: 2 },
  )
  app.renderer.start()

  try {
    await wait(() => themes?.ready === true)
    expect(current().mode()).toBe("light")
    expect(current().modes()).toEqual(["light"])
    expect(current().supports("dark")).toBeFalse()
    expect(current().setMode("dark")).toBeFalse()
    expect(current().set("dark-only")).toBeTrue()
    await wait(() => current().mode() === "dark")
    expect(current().modes()).toEqual(["dark"])
    expect(current().set("light-only")).toBeTrue()
    await wait(() => current().mode() === "light")
    expect(current().set("dual")).toBeTrue()
    await wait(() => current().mode() === "dark")
    expect(current().modes()).toEqual(["light", "dark"])
    expect(current().set("native")).toBeTrue()
    await wait(() => current().selected === "native")
    expect(current().modes()).toEqual(["dark"])
    expect(current().current.text.base.equals(RGBA.fromHex("#abcdef"))).toBeTrue()
  } finally {
    app.renderer.destroy()
  }
})

test.each([
  ["schema", { base: {}, light: {} }],
  ["partial mode", { base: { text: { base: "#ffffff" } }, light: {} }],
  [
    "token reference",
    {
      base: { ...getOpenCodeClassicTheme().base, text: { ...getOpenCodeClassicTheme().base.text, base: "$missing" } },
      light: getOpenCodeClassicTheme().light,
    },
  ],
] as const)("falls back to OpenCode when configured V2 theme %s is invalid", async (_label, source) => {
  let themes: ReturnType<typeof useThemes> | undefined
  let failure: ThemeError | undefined
  let unsubscribe: (() => void) | undefined
  const discovery = Promise.withResolvers<Record<string, unknown>>()

  function Probe() {
    const value = useThemes()
    themes = value
    unsubscribe = value.onError((error) => (failure = error))
    return <text>{value.selected}</text>
  }

  const app = await testRender(
    () => (
      <ConfigProvider config={createTuiResolvedConfig({ theme: { name: "invalid" } })}>
        <ThemeProvider mode="dark" source={{ discover: () => discovery.promise }}>
          <Probe />
        </ThemeProvider>
      </ConfigProvider>
    ),
    { width: 20, height: 2 },
  )
  app.renderer.start()
  discovery.resolve({ invalid: source })

  try {
    await wait(() => themes?.ready === true)
    expect(themes?.selected).toBe("opencode")
    expect(failure?.name).toBe("invalid")
    expect(failure?.error).toBeInstanceOf(Error)
    expect(failure?.error.message.length).toBeGreaterThan(0)
  } finally {
    unsubscribe?.()
    app.renderer.destroy()
  }
})

test("theme providers isolate active themes and error delivery", async () => {
  const invalid = { base: {}, light: {} }

  async function mount(name: string) {
    let themes: ReturnType<typeof useThemes> | undefined
    let failure: ThemeError | undefined
    const discovery = Promise.withResolvers<Record<string, unknown>>()

    function Probe() {
      const value = useThemes()
      themes = value
      value.onError((error) => (failure = error))
      return <text>{value.selected}</text>
    }

    const app = await testRender(
      () => (
        <ConfigProvider config={createTuiResolvedConfig({ theme: { name } })}>
          <ThemeProvider mode="dark" source={{ discover: () => discovery.promise }}>
            <Probe />
          </ThemeProvider>
        </ConfigProvider>
      ),
      { width: 20, height: 2 },
    )
    app.renderer.start()
    return {
      app,
      discovery,
      failure: () => failure,
      themes: () => themes,
    }
  }

  const first = await mount("invalid-first")
  const second = await mount("invalid-second")
  first.discovery.resolve({ "invalid-first": invalid })
  second.discovery.resolve({ "invalid-second": invalid })

  try {
    await wait(() => first.themes()?.ready === true && second.themes()?.ready === true)
    expect(first.themes()?.selected).toBe("opencode")
    expect(second.themes()?.selected).toBe("opencode")
    expect(first.themes()?.has("invalid-first")).toBeTrue()
    expect(first.themes()?.has("invalid-second")).toBeFalse()
    expect(second.themes()?.has("invalid-second")).toBeTrue()
    expect(second.themes()?.has("invalid-first")).toBeFalse()
    expect(first.failure()?.name).toBe("invalid-first")
    expect(second.failure()?.name).toBe("invalid-second")
  } finally {
    first.app.renderer.destroy()
    second.app.renderer.destroy()
  }
})

test("dialog surfaces are absolute and can be inherited through the theme context", async () => {
  let themes: ReturnType<typeof useThemes> | undefined
  let theme: ReturnType<typeof useTheme> | undefined
  let contextual: ReturnType<typeof useTheme> | undefined

  function ContextProbe() {
    contextual = useTheme()
    return <text>{contextual.text.base.toString()}</text>
  }

  function Probe() {
    themes = useThemes()
    theme = useTheme()
    return (
      <ThemeContextProvider context="dialog">
        <ContextProbe />
      </ThemeContextProvider>
    )
  }

  const app = await testRender(
    () => (
      <ConfigProvider config={createTuiResolvedConfig({ theme: { name: "opencode", mode: "dark" } })}>
        <ThemeProvider mode="dark" source={{ discover: async () => ({}) }}>
          <Probe />
        </ThemeProvider>
      </ConfigProvider>
    ),
    { width: 20, height: 2 },
  )
  app.renderer.start()

  try {
    await wait(() => themes?.ready === true)
    if (!themes || !theme || !contextual) throw new Error("Theme provider is not mounted")
    const dialog = theme.surface("dialog")
    expect(theme.surface("dialog")).toBe(dialog)
    expect(dialog.surface("dialog")).toBe(dialog)
    expect(dialog.background.base).toBe(themes.currentTokens().background.raised.base)
    expect(contextual.background.base).toBe(dialog.background.base)
    expect(contextual.text.base).toBe(dialog.text.base)
    expect(dialog.decrease(dialog.background.raised.base)).toBe(themes.currentTokens().hue.neutral[600])
  } finally {
    app.renderer.destroy()
  }
})
