import { parseModelReference, runWorkflow } from "@opencode/harness"
import type { RunReport } from "@opencode/harness"
import { OpenCode } from "@opencode/client"
import { Service } from "@opencode/client/effect/service"
import { Effect, Option } from "effect"
import { EOL } from "node:os"
import path from "node:path"
import { Commands } from "../../commands"
import { Runtime } from "../../../framework/runtime"
import { waitForPlugins } from "../../../services/plugin-startup"
import { ServerConnection } from "../../../services/server-connection"
import { errorMessage } from "../../../util/error"

const handler = Effect.fn("cli.harness.run")(function* (
  input: Runtime.Input<typeof Commands.commands.harness.commands.run>,
) {
  const directory = path.resolve(Option.getOrUndefined(input.directory) ?? process.cwd())
  const server = yield* ServerConnection.resolve()
  const client = OpenCode.make({ baseUrl: server.endpoint.url, headers: Service.headers(server.endpoint) })
  yield* waitForPlugins(client, directory)
  const report = yield* Effect.callback<RunReport, Error>((resume) => {
    const controller = new AbortController()
    const done = runWorkflow({
      workflow: path.resolve(input.workflow),
      task: input.task,
      directory,
      artifacts: Option.getOrUndefined(input.artifacts),
      model: Option.getOrUndefined(Option.map(input.model, parseModelReference)),
      signal: controller.signal,
      client: {
        sessions: client.session,
        events: client.event,
        message: client.message,
        shell: client.shell,
        permission: client.permission,
      },
    }).then(
      (value) => resume(Effect.succeed(value)),
      (cause: unknown) => resume(Effect.fail(cause instanceof Error ? cause : new Error(String(cause)))),
    )
    return Effect.promise(() => {
      controller.abort()
      return done.then(() => undefined)
    })
  })
  process.stdout.write(`${report.status}: ${path.join(report.runDirectory, "run.json")}` + EOL)
  if (report.status !== "passed") process.exitCode = 1
})

export default Runtime.handler(Commands.commands.harness.commands.run, (input) =>
  handler(input).pipe(
    Effect.catch((error) =>
      Effect.sync(() => {
        process.stderr.write(errorMessage(error) + EOL)
        process.exitCode = 1
      }),
    ),
  ),
)
