import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js"
import { createIgniteMcpServer, type IgniteEffectRunner, type ToolMode } from "./server.ts"

export async function serveMcp(request: Request, runEffect: IgniteEffectRunner, mode: ToolMode = "private") {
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

  const server = createIgniteMcpServer(runEffect, mode)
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
