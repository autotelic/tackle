#!/usr/bin/env node
import { readFile } from "node:fs/promises"
import { dnsmasqConfig, launchdPlist, servePreviewDns, splitDnsInstructions } from "./dns.ts"
import { startProxy } from "./proxy.ts"
import { routesFor } from "./routes.ts"

/**
 * The two operator commands the stack needs outside Alchemy: inspect the live routes, and serve
 * the preview proxy from them. Everything else is the Alchemy CLI.
 */

const argv = process.argv.slice(2)
const command = argv[0]

const value = (name: string, fallback: string): string => {
  const index = argv.indexOf("--" + name)
  return (index >= 0 ? argv[index + 1] : undefined) ?? fallback
}

const fail = (message: string): never => {
  console.error("stack: " + message)
  process.exit(1)
}

if (command === "routes") {
  console.log(JSON.stringify(await routesFor(), null, 2))
} else if (command === "dns") {
  const domain = value("domain", "")
  const address = value("address", "")
  if (domain === "" || address === "") fail("dns needs --domain and --address")
  const input = { domain, address, port: Number(value("port", "53")) }
  if (argv[1] === "plist") {
    console.log(
      launchdPlist({
        ...input,
        node: value("node", process.execPath),
        program: value("program", process.argv[1] ?? ""),
        ...(argv.includes("--listen") ? { listen: value("listen", address) } : {}),
      }),
    )
  } else if (argv[1] === "serve") {
    const server = await servePreviewDns(input)
    console.log("stack dns on " + String(server.port) + " for *." + domain + " -> " + address)
    const stop = async () => {
      await server.close()
      process.exit(0)
    }
    process.on("SIGINT", stop)
    process.on("SIGTERM", stop)
  } else {
    console.log(dnsmasqConfig(input))
    console.error(splitDnsInstructions(input))
  }
} else if (command === "proxy") {
  const port = Number(value("port", "32080"))
  const keyPath = value("key", "")
  const certPath = value("cert", "")
  if (keyPath === "" || certPath === "") fail("proxy needs --key and --cert")
  const [key, cert] = await Promise.all([readFile(keyPath, "utf8"), readFile(certPath, "utf8")])
  let table = await routesFor()
  setInterval(() => {
    routesFor()
      .then((routes) => {
        table = routes
      })
      .catch(() => {})
  }, 1_000)
  const handle = startProxy({
    port,
    key,
    cert,
    routes: () => table,
    log: (line) => console.log(line),
  })
  console.log("stack proxy on " + port + " (" + table.length + " routes)")
  const stop = async () => {
    await handle.close()
    process.exit(0)
  }
  process.on("SIGINT", stop)
  process.on("SIGTERM", stop)
} else {
  fail(
    "commands: routes | proxy --port <n> --key <path> --cert <path> | dns --domain <d> --address <ip> | dns serve --domain <d> --address <ip> [--port <n>] | dns plist --domain <d> --address <ip> [--node <path>] [--program <path>]",
  )
}
