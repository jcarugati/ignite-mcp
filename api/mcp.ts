import { createHash, timingSafeEqual } from "node:crypto"
import * as ManagedRuntime from "effect/ManagedRuntime"
import { IgniteClient } from "../src/client.ts"
import { serveMcp } from "../src/http.ts"

interface McpHttpHandlerOptions {
  readonly getAuthToken?: () => string | undefined
}

const sha256 = (value: string): Buffer => createHash("sha256").update(value, "utf8").digest()

const isAuthorized = (authHeader: string | null, expectedToken: string): boolean => {
  if (authHeader === null) return false
  const match = /^Bearer\s+(\S+)$/i.exec(authHeader.trim())
  if (match === null || match[1] === undefined) return false
  return timingSafeEqual(sha256(match[1]), sha256(expectedToken))
}

// Module-scope runtime so warm serverless instances reuse the in-memory gs_ignite session cookie.
const sharedRuntime = ManagedRuntime.make(IgniteClient.layerFromEnv)

export const createMcpHttpHandler = (
  options: McpHttpHandlerOptions = {}
): ((request: Request) => Promise<Response>) => {
  const getAuthToken = options.getAuthToken ?? (() => process.env["MCP_AUTH_TOKEN"])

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

    return serveMcp(request, (effect) => sharedRuntime.runPromiseExit(effect))
  }
}

export default {
  fetch: createMcpHttpHandler()
}
