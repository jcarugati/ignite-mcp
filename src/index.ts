#!/usr/bin/env node
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js"
import * as Effect from "effect/Effect"
import * as ManagedRuntime from "effect/ManagedRuntime"
import { IgniteClient } from "./client.ts"
import { createIgniteMcpServer } from "./server.ts"

const main = async (): Promise<void> => {
  const runtime = ManagedRuntime.make(IgniteClient.layerFromEnv)

  // Fail fast at startup if Ignite configuration is missing or invalid.
  await runtime.runPromise(IgniteClient.use(() => Effect.void))

  const server = createIgniteMcpServer((effect) => runtime.runPromiseExit(effect))
  const transport = new StdioServerTransport()
  await server.connect(transport)

  const shutdown = () => {
    void server.close().finally(() => runtime.dispose())
  }

  process.once("SIGINT", shutdown)
  process.once("SIGTERM", shutdown)
}

main().catch((error: unknown) => {
  const message = error instanceof Error ? error.message : "Failed to start ignite-mcp."
  process.stderr.write(`ignite-mcp: ${message}\n`)
  process.exit(1)
})
