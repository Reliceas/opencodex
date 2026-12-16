/** @jsxImportSource @opentui/solid */
import { testRender } from "@opentui/solid"
import { expect, test } from "bun:test"
import { Logo } from "../../src/component/logo"
import { ConfigProvider } from "../../src/config"
import { ThemeProvider } from "../../src/context/theme"
import { emptyThemeSource, tmpdir } from "../fixture/fixture"
import { TestTuiContexts } from "../fixture/tui-environment"
import { createTuiResolvedConfig } from "../fixture/tui-runtime"

const renderLogo = (directory: string, width: number) =>
  testRender(
    () => (
      <TestTuiContexts directory={directory} paths={{ state: directory }}>
        <ConfigProvider config={createTuiResolvedConfig()}>
          <ThemeProvider mode="dark" source={emptyThemeSource}>
            <Logo />
          </ThemeProvider>
        </ConfigProvider>
      </TestTuiContexts>
    ),
    { width, height: 20 },
  )

test("the wordmark spells CODEX with a distinct D and a joined X", async () => {
  await using temporary = await tmpdir()
  const app = await renderLogo(temporary.path, 80)

  try {
    app.renderer.start()
    await app.waitForFrame((frame) => frame.includes("█▀▀▀ █▀▀█"))
    const frame = app.captureCharFrame()
    // D closes with a rounded top-right corner, so CODEX cannot read as COOEX.
    expect(frame).toContain("█▀▀▀ █▀▀█ █▀▀▄ █▀▀█ █  █")
    // The bottom rail stays on the same line as the other letters instead of hanging below it.
    expect(frame).toContain("▀▀▀▀ ▀▀▀▀ ▀▀▀▀ ▀▀▀▀ █  █")
    // X crosses through the middle instead of leaving a gap that reads as H.
    expect(frame).toContain("█    █  █ █  █ █▀▀▀  ██ ")
    // No stray accent block floats above the wordmark.
    expect(frame.split("\n")[0]).not.toContain("▄")
  } finally {
    app.renderer.destroy()
  }
})

test("the compact layout stacks the full wordmark", async () => {
  await using temporary = await tmpdir()
  const app = await renderLogo(temporary.path, 30)

  try {
    app.renderer.start()
    await app.waitForFrame((frame) => frame.includes("█▀▀█"))
    const frame = app.captureCharFrame()
    expect(frame).toContain("█▀▀█ █▀▀█ █▀▀█ █▀▀▄")
    expect(frame).toContain("█▀▀▀ █▀▀█ █▀▀▄ █▀▀█ █  █")
  } finally {
    app.renderer.destroy()
  }
})

test("the smallest layout keeps the go mark", async () => {
  await using temporary = await tmpdir()
  const app = await renderLogo(temporary.path, 18)

  try {
    app.renderer.start()
    await app.waitForFrame((frame) => frame.includes("█▀▀█"))
    const frame = app.captureCharFrame()
    expect(frame).toContain("█▀▀█")
    expect(frame).toContain("█  █")
    expect(frame).toContain("▀▀▀▀")
  } finally {
    app.renderer.destroy()
  }
})
