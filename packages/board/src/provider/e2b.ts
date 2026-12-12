import { Sandbox } from "e2b"
import { Effect } from "effect"
import { HostedError } from "./errors.ts"
import type { HostedClient, HostedSandbox } from "./hosted.ts"

/**
 * E2B, through its SDK.
 *
 * The key is read from `E2B_API_KEY` unless passed. The public URL is E2B's own:
 * `https://<port>-<sandboxID>.<domain>`, so the preview is a `providerUrl` and the machine's proxy
 * is not involved. Exec runs through the sandbox's command module; the shell quoting is explicit
 * because `run` takes a command line, not an argv.
 */

export interface E2bOptions {
  readonly apiKey?: string | undefined
  /** The app's front-door port inside the sandbox; the URL's leftmost label. */
  readonly port?: number | undefined
  readonly timeoutMs?: number | undefined
  /** Injected for tests; defaults to the SDK's class. */
  readonly sandboxClass?: typeof Sandbox | undefined
}

const quote = (value: string): string => "'" + value.replaceAll("'", "'\\''") + "'"

export const e2bClient = (options: E2bOptions = {}): HostedClient => {
  const S = options.sandboxClass ?? Sandbox
  const apiKey = options.apiKey ?? process.env["E2B_API_KEY"]
  const port = options.port ?? 8080

  const wrap = (sandbox: Sandbox): HostedSandbox => ({
    id: sandbox.sandboxId,
    url: "https://" + sandbox.getHost(port),
    exec: (argv) =>
      Effect.tryPromise({
        try: async () => {
          const result = await sandbox.commands.run(argv.map(quote).join(" "))
          return { code: result.exitCode, stdout: result.stdout, stderr: result.stderr }
        },
        catch: (cause) => new HostedError({ message: "e2b exec: " + String(cause) }),
      }),
    stop: Effect.tryPromise({
      try: async () => {
        await sandbox.kill()
      },
      catch: (cause) => new HostedError({ message: "e2b stop: " + String(cause) }),
    }),
  })

  return {
    create: (input) =>
      input.arch === "amd64"
        ? Effect.tryPromise({
            try: async () => {
              const sandbox = await S.create(input.template, {
                ...(apiKey === undefined ? {} : { apiKey }),
                ...(options.timeoutMs === undefined ? {} : { timeoutMs: options.timeoutMs }),
                metadata: { key: input.key },
              })
              return wrap(sandbox)
            },
            catch: (cause) => new HostedError({ message: "e2b create: " + String(cause) }),
          })
        : Effect.fail(
            new HostedError({
              message: "e2b templates are linux/amd64; " + input.arch + " is not supported",
            }),
          ),

    find: (key) =>
      Effect.tryPromise({
        try: async () => {
          const paginator = S.list({
            ...(apiKey === undefined ? {} : { apiKey }),
            query: { metadata: { key } },
          })
          if (!paginator.hasNext) return undefined
          const [found] = await paginator.nextItems()
          if (found === undefined) return undefined
          const connected = await S.connect(found.sandboxId, {
            ...(apiKey === undefined ? {} : { apiKey }),
          })
          return wrap(connected)
        },
        catch: (cause) => new HostedError({ message: "e2b find: " + String(cause) }),
      }),
  }
}
