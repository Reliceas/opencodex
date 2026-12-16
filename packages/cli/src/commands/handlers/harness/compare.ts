import { compareRunArtifacts, renderRunComparison } from "@opencode/harness"
import { Effect, Option } from "effect"
import { writeFile } from "node:fs/promises"
import { EOL } from "node:os"
import path from "node:path"
import { Commands } from "../../commands"
import { Runtime } from "../../../framework/runtime"
import { errorMessage } from "../../../util/error"

const handler = Effect.fn("cli.harness.compare")(function* (
  input: Runtime.Input<typeof Commands.commands.harness.commands.compare>,
) {
  const comparison = yield* Effect.tryPromise({
    try: () => compareRunArtifacts(path.resolve(input.baseline), path.resolve(input.candidate)),
    catch: (cause) => cause,
  })
  const rendered = renderRunComparison(comparison, input.format)
  const output = Option.getOrUndefined(input.output)
  if (output) {
    const file = path.resolve(output)
    yield* Effect.tryPromise({
      try: () => writeFile(file, rendered),
      catch: (cause) => cause,
    })
    process.stdout.write(`comparison: ${file}` + EOL)
  } else {
    process.stdout.write(rendered)
  }
  if (input.failOnRegression && comparison.regressions.length > 0) process.exitCode = 1
})

export default Runtime.handler(Commands.commands.harness.commands.compare, (input) =>
  handler(input).pipe(
    Effect.catch((error) =>
      Effect.sync(() => {
        process.stderr.write(errorMessage(error) + EOL)
        process.exitCode = 1
      }),
    ),
  ),
)
