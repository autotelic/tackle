#!/usr/bin/env node
// The compatibility entry point for existing factory callers. The canonical command is
// `board`; this forwards into the built command surface and exits with its code.
import { factoryMain } from "../dist/factory/cli.js"

// A completed pass can leave a harness client handle open (OpenCode's background session
// is one), so Node would stay alive after the receipt is printed. The bin is one-shot; the
// in-process `factoryMain` used by board keeps its own lifetime. One tick lets stdout flush.
factoryMain().then(
  () => setImmediate(() => process.exit(0)),
  (cause) => {
    console.error("factory: " + String(cause))
    setImmediate(() => process.exit(1))
  },
)
