import { loadWorkflow } from "@opencode/harness"
import { Effect } from "effect"
import { EOL } from "node:os"
import path from "node:path"
import { Commands } from "../../commands"
import { Runtime } from "../../../framework/runtime"
import { errorMessage } from "../../../util/error"

const handler = Effect.fn("cli.harness.validate")(function* (
  input: Runtime.Input<typeof Commands.commands.harness.commands.validate>,
) {
  const workflow = yield* Effect.tryPromise({
    try: () => loadWorkflow(path.resolve(input.workflow)),
    catch: (cause) => cause,
  })
  process.stdout.write(`valid: ${workflow.name} (${workflow.stages.length} stages)` + EOL)
})

export default Runtime.handler(Commands.commands.harness.commands.validate, (input) =>
  handler(input).pipe(
    Effect.catch((error) =>
      Effect.sync(() => {
        process.stderr.write(errorMessage(error) + EOL)
        process.exitCode = 1
      }),
    ),
  ),
)
