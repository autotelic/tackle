#!/usr/bin/env node
import { readFile } from "node:fs/promises"
import { Effect } from "effect"
import { dnsmasqConfig, launchdPlist, servePreviewDns, splitDnsInstructions } from "./dns.ts"
import { ensureMacbook, observeMacbook, stopMacbook, type MacbookProps } from "./macbook.ts"
import { startProxy } from "./proxy.ts"
import { readRoutes, reprobeRoutes, routesFor, writeHostConfig } from "./routes.ts"

/**
 * The operator commands the stack needs outside Alchemy: the live routes, the preview proxy, the
 * wildcard resolver, and the Mac host that starts the first two. Everything else is the Alchemy CLI.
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
} else if (command === "host") {
  const sub = argv[1]
  const domain = value("domain", "")
  const address = value("address", "")
  const cert = value("cert", "")
  const key = value("key", "")
  if (domain === "" || address === "" || cert === "" || key === "")
    fail("host needs --domain, --address, --cert and --key")
  const props: MacbookProps = {
    id: value("id", "macbook"),
    host: value("host", "macbook"),
    domain,
    address,
    proxyPort: Number(value("proxy-port", "32080")),
    cert,
    key,
    ...(value("home", "") === "" ? {} : { home: value("home", "") }),
    ...(value("launch-agents", "") === "" ? {} : { launchAgents: value("launch-agents", "") }),
    ...(value("resolver", "") === "" ? {} : { resolver: value("resolver", "") }),
    ...(value("program", "") === "" ? {} : { program: value("program", "") }),
    ...(value("node", "") === "" ? {} : { node: value("node", "") }),
  }
  if (sub === "down") {
    await Effect.runPromise(stopMacbook(props))
    console.log("stack host down: proxy stopped")
  } else if (sub === "status") {
    const observed = await Effect.runPromise(
      observeMacbook(props).pipe(
        Effect.match({
          onFailure: () => undefined,
          onSuccess: (mac) => mac,
        }),
      ),
    )
    if (observed === undefined) {
      console.log("stack host absent: " + props.id)
    } else {
      const mac = observed
      console.log(
        "stack host " +
          mac.id +
          ": proxy " +
          mac.proxy +
          ", dns " +
          mac.dns +
          " (" +
          mac.resolver +
          ")",
      )
      if (mac.dns === "needs-root") console.error(mac.install)
    }
  } else if (sub === "up" || sub === undefined) {
    const mac = await Effect.runPromise(ensureMacbook(props))
    await writeHostConfig({ domain: mac.domain, proxyPort: mac.proxyPort }, props.home)
    const before = await readRoutes(props.home)
    const live = await reprobeRoutes(props.home)
    console.log(
      "stack host up: " + mac.id + " proto " + mac.domain + " on :" + String(mac.proxyPort),
    )
    console.log("  proxy    " + mac.proxy + " (" + mac.plist + ")")
    console.log("  dns      " + mac.dns + " (" + mac.resolver + ")")
    console.log(
      "  routes   " +
        String(live.length) +
        " live" +
        (before.length === live.length
          ? ""
          : ", " + String(before.length - live.length) + " dead removed"),
    )
    if (mac.dns === "needs-root") console.error(mac.install)
  } else {
    fail("host commands: up | status | down")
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
    "commands: routes | proxy --port <n> --key <path> --cert <path> | dns --domain <d> --address <ip> | dns serve --domain <d> --address <ip> [--port <n>] | dns plist --domain <d> --address <ip> [--node <path>] [--program <path>] | host up|status|down --domain <d> --address <ip> --cert <path> --key <path> [--proxy-port <n>]",
  )
}
