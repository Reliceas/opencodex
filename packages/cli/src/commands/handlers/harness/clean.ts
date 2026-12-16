import { cleanRunArtifacts, parseCleanupDuration, renderArtifactCleanupResult } from "@opencode/harness"
import { Effect, Option } from "effect"
import { EOL } from "node:os"
import { Commands } from "../../commands"
import { Runtime } from "../../../framework/runtime"
import { errorMessage } from "../../../util/error"

const handler = Effect.fn("cli.harness.clean")(function* (
  input: Runtime.Input<typeof Commands.commands.harness.commands.clean>,
) {
  const rendered = yield* Effect.tryPromise({
    try: async () => {
      const olderThan = Option.getOrUndefined(input.olderThan)
      const result = await cleanRunArtifacts({
        directory: Option.getOrUndefined(input.directory),
        keep: Option.getOrUndefined(input.keep),
        olderThanMs: olderThan === undefined ? undefined : parseCleanupDuration(olderThan),
        dryRun: input.dryRun,
      })
      return renderArtifactCleanupResult(result, input.format)
    },
    catch: (cause) => cause,
  })
  process.stdout.write(rendered)
})

export default Runtime.handler(Commands.commands.harness.commands.clean, (input) =>
  handler(input).pipe(
    Effect.catch((error) =>
      Effect.sync(() => {
        process.stderr.write(errorMessage(error) + EOL)
        process.exitCode = 1
      }),
    ),
  ),
)
