import { createHash, timingSafeEqual } from "node:crypto"
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js"
import { ManagedRuntime } from "effect"
import { IgniteClient, type IgniteConfigError } from "../src/client.ts"
import { createIgniteMcpServer } from "../src/server.ts"

export interface McpHttpHandlerOptions {
  readonly getAuthToken?: () => string | undefined
  readonly getRuntime?: () => ManagedRuntime.ManagedRuntime<IgniteClient, IgniteConfigError>
}

const sha256 = (value: string): Buffer => createHash("sha256").update(value, "utf8").digest()

const isAuthorized = (authHeader: string | null, expectedToken: string): boolean => {
  if (authHeader === null) return false
  const match = /^Bearer\s+(\S+)$/i.exec(authHeader.trim())
  if (match === null || match[1] === undefined) return false
  return timingSafeEqual(sha256(match[1]), sha256(expectedToken))
}

// Module-scope runtime so warm serverless instances reuse the in-memory gs_ignite session cookie.
let sharedRuntime: ManagedRuntime.ManagedRuntime<IgniteClient, IgniteConfigError> | undefined

const getSharedRuntime = (): ManagedRuntime.ManagedRuntime<IgniteClient, IgniteConfigError> => {
  if (sharedRuntime === undefined) {
    sharedRuntime = ManagedRuntime.make(IgniteClient.layerFromEnv)
  }
  return sharedRuntime
}

export const createMcpHttpHandler = (
  options: McpHttpHandlerOptions = {}
): ((request: Request) => Promise<Response>) => {
  const getAuthToken = options.getAuthToken ?? (() => process.env["MCP_AUTH_TOKEN"])
  const getRuntime = options.getRuntime ?? getSharedRuntime

  return async (request: Request): Promise<Response> => {
    const expectedToken = getAuthToken()?.trim()
    if (!expectedToken) {
      return Response.json(
        { error: "Server misconfigured: MCP_AUTH_TOKEN is not set." },
        { status: 500 }
      )
    }

    if (!isAuthorized(request.headers.get("authorization"), expectedToken)) {
      return Response.json(
        { error: "Unauthorized" },
        { status: 401, headers: { "www-authenticate": "Bearer" } }
      )
    }

    if (request.method !== "POST") {
      return Response.json(
        {
          jsonrpc: "2.0",
          error: { code: -32000, message: "Method not allowed." },
          id: null
        },
        { status: 405, headers: { allow: "POST" } }
      )
    }

    const runtime = getRuntime()
    const server = createIgniteMcpServer((effect) => runtime.runPromiseExit(effect))
    const transport = new WebStandardStreamableHTTPServerTransport({ enableJsonResponse: true })

    try {
      await server.connect(transport)
      return await transport.handleRequest(request)
    } catch {
      return Response.json(
        {
          jsonrpc: "2.0",
          error: { code: -32603, message: "Internal server error." },
          id: null
        },
        { status: 500 }
      )
    } finally {
      await server.close()
    }
  }
}

export default {
  fetch: createMcpHttpHandler()
}
