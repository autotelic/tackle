/**
 * Wildcard preview resolution.
 *
 * MagicDNS has no wildcard: `app.domain` resolves only if a record exists. The app owns its
 * subdomains (`app.`, `app.auth.`), so the machine runs one resolver for `*.domain` and asks
 * Tailscale's split DNS to use it for that domain. This module only writes the configuration;
 * the admin step is the operator's.
 */

export interface PreviewDnsInput {
  /** The app's domain, e.g. `shaktitrees.localhost`. */
  readonly domain: string
  /** The machine's tailnet address (the `100.x` the resolver answers with). */
  readonly address: string
  /**
   * The resolver's port. The default is 53 because Tailscale's admin console takes a nameserver
   * address without a port; binding the tailnet address only keeps it off the LAN.
   */
  readonly port?: number | undefined
  /** The interface to bind; the tailnet address by default, so the LAN is not exposed. */
  readonly listen?: string | undefined
}

export const dnsmasqConfig = (input: PreviewDnsInput): string => {
  const port = input.port ?? 53
  return [
    "# Preview resolution for the factory. One resolver, one wildcard.",
    "port=" + port,
    "listen-address=" + input.address,
    "bind-interfaces",
    "no-resolv",
    "address=/." + input.domain + "/" + input.address,
    "",
  ].join("\n")
}

export const splitDnsInstructions = (input: PreviewDnsInput): string => {
  const port = input.port ?? 53
  return [
    "1. Start the resolver on this machine:",
    "   stack dns serve --domain " +
      input.domain +
      " --address " +
      input.address +
      " --port " +
      String(port),
    "   (dnsmasq also works: dnsmasq --conf-file=<the generated config> --keep-in-foreground &)",
    "",
    "2. Tell Tailscale to use it for the app's domain (admin console → DNS → Nameservers →",
    "   Split DNS):",
    "     domain:     " + input.domain,
    "     nameserver: 127.0.0.1 (on this machine) or " + input.address + ":" + port,
    "",
    "3. Advertise it to peers only for that domain; never as a global resolver.",
    "   `tailscale dns status` shows the split-DNS entry once synced.",
    "",
    "4. Issue a certificate for the domain (a local CA for development, or",
    "   `tailscale cert` for a real tailnet name) and point the proxy at it.",
    "",
  ].join("\n")
}

/** The address line only, for a configuration file that already has the rest. */
export const wildcardAddress = (input: PreviewDnsInput): string =>
  "address=/." + input.domain + "/" + input.address

/**
 * One DNS answer for a preview query.
 *
 * The wildcard is answered here instead of by dnsmasq so the machine needs no extra daemon:
 * every name at or below the app's domain resolves to the address the caller gave. Anything
 * else is NXDOMAIN. AAAA is NODATA rather than a v6 guess; the preview proxy listens on IPv4.
 *
 * @param query - the wire query, as a UDP datagram carries it.
 * @param input - the domain and the address to answer with.
 * @returns the response bytes, or undefined when the packet is too malformed to answer.
 */
export const previewDnsResponse = (
  query: Uint8Array,
  input: PreviewDnsInput,
): Uint8Array | undefined => {
  if (query.length < 12) return undefined
  const id = (query[0]! << 8) | query[1]!
  const flags = (query[2]! << 8) | query[3]!
  if ((flags & 0x8000) !== 0) return undefined
  const questions = (query[4]! << 8) | query[5]!
  if (questions !== 1) return nxdomain(id)
  let offset = 12
  const labels: Array<string> = []
  for (;;) {
    if (offset >= query.length) return undefined
    const length = query[offset]!
    offset += 1
    if (length === 0) break
    if ((length & 0xc0) !== 0 || offset + length > query.length) return undefined
    labels.push(String.fromCharCode(...query.subarray(offset, offset + length)).toLowerCase())
    offset += length
  }
  if (offset + 4 > query.length) return undefined
  const type = (query[offset]! << 8) | query[offset + 1]!
  const questionEnd = offset + 4
  const name = labels.join(".")
  const domain = input.domain.toLowerCase()
  const covers = name === domain || name.endsWith("." + domain)
  if (!covers) return nxdomain(id)

  const question = query.subarray(12, questionEnd)
  const answers = type === 1 ? input.address.split(".").map(Number) : undefined
  const wellFormed =
    answers !== undefined &&
    answers.length === 4 &&
    answers.every((part) => Number.isInteger(part) && part >= 0 && part <= 255)
  if (!wellFormed) return nodata(id, question)

  // Response: QR=1, RD copied, RA=1, one answer. The question is echoed verbatim and the answer
  // name is a pointer to it, which is what every resolver expects for a single-question reply.
  const header = new Uint8Array(12)
  header[0] = id >> 8
  header[1] = id & 0xff
  header[2] = 0x80 | (flags & 0x01)
  header[3] = 0x80
  header[5] = 1
  header[7] = 1
  const answer = new Uint8Array(16)
  answer[0] = 0xc0
  answer[1] = 0x0c
  answer[2] = 0
  answer[3] = 1
  answer[4] = 0
  answer[5] = 1
  // 30 seconds: a bench's address is stable for its life, and a short TTL keeps a rebind quick.
  // TTL is answer[6..9], RDLENGTH answer[10..11], RDATA answer[12..15].
  answer[9] = 30
  answer[11] = 4
  answer.set(answers!, 12)
  return concat([header, question, answer])
}

const concat = (parts: ReadonlyArray<Uint8Array>): Uint8Array => {
  const out = new Uint8Array(parts.reduce((total, part) => total + part.length, 0))
  let at = 0
  for (const part of parts) {
    out.set(part, at)
    at += part.length
  }
  return out
}

const nxdomain = (id: number): Uint8Array => {
  const header = new Uint8Array(12)
  header[0] = id >> 8
  header[1] = id & 0xff
  header[2] = 0x80
  header[3] = 0x83
  return header
}

const nodata = (id: number, question: Uint8Array): Uint8Array => {
  const header = new Uint8Array(12)
  header[0] = id >> 8
  header[1] = id & 0xff
  header[2] = 0x80
  header[3] = 0x80
  header[5] = 1
  return concat([header, question])
}

export interface PreviewDnsServer {
  readonly port: number
  readonly close: () => Promise<void>
}

/**
 * Serve the wildcard on UDP for the tailnet's split-DNS forwarder.
 *
 * The operator still names the nameserver in the Tailscale admin console; that is the one step
 * that cannot be done from the machine, and this function deliberately does not pretend it can.
 */
export const servePreviewDns = async (input: PreviewDnsInput): Promise<PreviewDnsServer> => {
  const { createSocket } = await import("node:dgram")
  const socket = createSocket("udp4")
  const port = input.port ?? 53
  await new Promise<void>((resolve, reject) => {
    socket.once("error", reject)
    socket.bind(port, input.listen ?? input.address, () => {
      socket.off("error", reject)
      resolve()
    })
  })
  socket.on("message", (message, remote) => {
    const answer = previewDnsResponse(new Uint8Array(message), input)
    if (answer !== undefined) socket.send(answer, remote.port, remote.address)
  })
  const bound = socket.address().port
  return {
    port: bound,
    close: () =>
      new Promise((resolve) => {
        socket.close(() => resolve())
      }),
  }
}

export interface LaunchdInput extends PreviewDnsInput {
  /** The node binary the service runs; the one serving the CLI by default. */
  readonly node: string
  /** The CLI entry point (`bin/stack.js`). */
  readonly program: string
  /** A launchd label; the plist is named after it. */
  readonly label?: string | undefined
}

/**
 * A LaunchDaemon that keeps the resolver on the tailnet address.
 *
 * Port 53 needs root, and the tailnet address may not exist at boot, so the daemon binds the
 * tailnet IP only and Let launchd restart it until the interface is up. This is the one part of
 * split DNS that cannot be done unprivileged; the admin entry is the other.
 */
export const launchdPlist = (input: LaunchdInput): string => {
  const label = input.label ?? "dev.factory.preview-dns"
  const args = [
    input.node,
    input.program,
    "dns",
    "serve",
    "--domain",
    input.domain,
    "--address",
    input.address,
    ...(input.port === undefined ? [] : ["--port", String(input.port)]),
    ...(input.listen === undefined ? [] : ["--listen", input.listen]),
  ]
  const escape = (value: string): string =>
    value.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;")
  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
    '<plist version="1.0">',
    "<dict>",
    "  <key>Label</key>",
    "  <string>" + escape(label) + "</string>",
    "  <key>ProgramArguments</key>",
    "  <array>",
    ...args.map((arg) => "    <string>" + escape(arg) + "</string>"),
    "  </array>",
    "  <key>RunAtLoad</key>",
    "  <true/>",
    "  <key>KeepAlive</key>",
    "  <true/>",
    "  <key>ProcessType</key>",
    "  <string>Background</string>",
    "  <key>StandardErrorPath</key>",
    "  <string>/tmp/" + escape(label) + ".err</string>",
    "</dict>",
    "</plist>",
    "",
  ].join("\n")
}
