import { renderArtifactScan, scanRunArtifacts } from "@opencode/harness"
import { Effect, Option } from "effect"
import { writeFile } from "node:fs/promises"
import { EOL } from "node:os"
import path from "node:path"
import { Commands } from "../../commands"
import { Runtime } from "../../../framework/runtime"
import { errorMessage } from "../../../util/error"

const handler = Effect.fn("cli.harness.report")(function* (
  input: Runtime.Input<typeof Commands.commands.harness.commands.report>,
) {
  const rendered = yield* Effect.tryPromise({
    try: async () => renderArtifactScan(await scanRunArtifacts(Option.getOrUndefined(input.directory)), input.format),
    catch: (cause) => cause,
  })
  const output = Option.getOrUndefined(input.output)
  if (output) {
    const file = path.resolve(output)
    yield* Effect.tryPromise({
      try: () => writeFile(file, rendered),
      catch: (cause) => cause,
    })
    process.stdout.write(`report: ${file}` + EOL)
    return
  }
  process.stdout.write(rendered)
})

export default Runtime.handler(Commands.commands.harness.commands.report, (input) =>
  handler(input).pipe(
    Effect.catch((error) =>
      Effect.sync(() => {
        process.stderr.write(errorMessage(error) + EOL)
        process.exitCode = 1
      }),
    ),
  ),
)
