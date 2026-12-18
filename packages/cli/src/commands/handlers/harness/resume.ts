import { resumeRun } from "@opencode/harness"
import type { ResumeRunOptions } from "@opencode/harness"
import { OpenCode } from "@opencode/client"
import { Service } from "@opencode/client/effect/service"
import { Effect } from "effect"
import { EOL } from "node:os"
import path from "node:path"
import { Commands } from "../../commands"
import { Runtime } from "../../../framework/runtime"
import { waitForPlugins } from "../../../services/plugin-startup"
import { ServerConnection } from "../../../services/server-connection"
import { errorMessage } from "../../../util/error"

const handler = Effect.fn("cli.harness.resume")(function* (
  input: Runtime.Input<typeof Commands.commands.harness.commands.resume>,
) {
  const directory = path.resolve(input.directory)
  const server = yield* ServerConnection.resolve()
  const client = OpenCode.make({ baseUrl: server.endpoint.url, headers: Service.headers(server.endpoint) })
  yield* waitForPlugins(client, directory)
  const options: ResumeRunOptions = {
    client: {
      sessions: client.session,
      events: client.event,
      message: client.message,
      shell: client.shell,
      permission: client.permission,
    },
  }
  const report = yield* Effect.tryPromise({ try: () => resumeRun(directory, options), catch: (cause) => cause })
  process.stdout.write(`${report.status}: ${path.join(report.runDirectory, "run.json")}` + EOL)
  if (report.status !== "passed") process.exitCode = 1
})

export default Runtime.handler(Commands.commands.harness.commands.resume, (input) =>
  handler(input).pipe(
    Effect.catch((error) =>
      Effect.sync(() => {
        process.stderr.write(errorMessage(error) + EOL)
        process.exitCode = 1
      }),
    ),
  ),
)
