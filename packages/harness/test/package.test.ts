import { expect, test } from "bun:test"
import path from "node:path"

test("published package includes the source files referenced by exports and bin", async () => {
  const manifest: { files?: unknown } = await Bun.file(path.resolve(import.meta.dir, "../package.json")).json()

  expect(manifest.files).toContain("src")
})
