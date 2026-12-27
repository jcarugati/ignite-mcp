import { createCipheriv, createDecipheriv, createHash, createHmac, randomBytes } from "node:crypto"

type Session = { cookie: string; entrance: string }
export type Query = (sql: string, params: string[]) => Promise<Record<string, unknown>[]>
export type Client = { client_id: string; redirect_uri: string }
export type Authorization = Client & { state: string; code_challenge: string }
const nonce = () => randomBytes(32).toString("base64url")
export const scope = "ignite"
export const lifetime = 3600

export function links(query: Query, key: Buffer, resource: string) {
  const mac = (...parts: string[]) =>
    createHmac("sha256", key).update(JSON.stringify([resource, scope, ...parts])).digest()
  const digest = (...parts: string[]) => mac(...parts).toString("base64url")
  // Only the exact code, client, callback and PKCE proof can reconstruct this random grant.
  const tokenFor = (code: string, client: Client, challenge: string) =>
    digest("access", code, client.client_id, client.redirect_uri, challenge)

  return {
    async start(request: Authorization | null) {
      const csrf = nonce()
      const cookie = nonce()
      await query(`WITH old_forms AS (DELETE FROM ignite_forms WHERE expires_at <= now()),
                        old_links AS (DELETE FROM ignite_links WHERE expires_at <= now()),
                        old_attempts AS (DELETE FROM ignite_attempts WHERE expires_at <= now())
                   INSERT INTO ignite_forms (digest, request) VALUES ($1, $2)`,
        [digest("form", csrf, cookie), JSON.stringify(request)])
      return { csrf, cookie }
    },
    async consume(csrf: string, cookie: string) {
      const [row] = await query(
        "DELETE FROM ignite_forms WHERE digest = $1 AND expires_at > now() RETURNING request",
        [digest("form", csrf, cookie)])
      return row?.request as Authorization | null | undefined
    },
    async allowAttempt(kind: "ip" | "login" | "booking", value: string, limit: number) {
      const [row] = await query(`
        INSERT INTO ignite_attempts VALUES ($1, 1, now() + interval '5 minutes')
        ON CONFLICT (digest) DO UPDATE SET
          attempts = CASE WHEN ignite_attempts.expires_at <= now() THEN 1 ELSE ignite_attempts.attempts + 1 END,
          expires_at = CASE WHEN ignite_attempts.expires_at <= now() THEN excluded.expires_at ELSE ignite_attempts.expires_at END
        RETURNING attempts`, [digest(kind, value)])
      return Number(row?.attempts) <= limit
    },
    async clearAttempts(kind: "booking", value: string) {
      await query("DELETE FROM ignite_attempts WHERE digest = $1", [digest(kind, value)])
    },
    async issue(login: string, auth: Authorization, session: Session) {
      const account = digest("account", login)
      const code = nonce()
      const token = tokenFor(code, auth, auth.code_challenge)
      const iv = randomBytes(12)
      const cipher = createCipheriv("aes-256-gcm", mac("session", account, token), iv)
      const box = Buffer.concat([iv, cipher.update(JSON.stringify(session), "utf8"), cipher.final(), cipher.getAuthTag()])
      // Replace the whole grant. An old code or token can never follow a relink.
      await query(`
        INSERT INTO ignite_links (account, client_id, redirect_uri, digest, session_box, expires_at)
        VALUES ($1, $2, $3, $4, $5, now() + interval '1 minute')
        ON CONFLICT (account, client_id) DO UPDATE SET
          redirect_uri = excluded.redirect_uri, digest = excluded.digest, session_box = excluded.session_box,
          active = false, expires_at = excluded.expires_at`,
        [account, auth.client_id, auth.redirect_uri, digest("token", token), box.toString("base64")])
      return code
    },
    async exchange(client: Client, code: string, verifier: string) {
      const token = tokenFor(code, client, createHash("sha256").update(verifier).digest("base64url"))
      const [row] = await query(`
        UPDATE ignite_links SET active = true, expires_at = now() + $4::int * interval '1 second'
        WHERE digest = $1 AND client_id = $2 AND redirect_uri = $3 AND NOT active AND expires_at > now()
        RETURNING active`, [digest("token", token), client.client_id, client.redirect_uri, String(lifetime)])
      return row ? token : undefined
    },
    async session(token: string, allowed: (client: Client) => boolean) {
      const [row] = await query(`
        SELECT account, client_id, redirect_uri, session_box FROM ignite_links
        WHERE digest = $1 AND active AND expires_at > now()`, [digest("token", token)])
      if (!row || !allowed(row as Client)) return
      const box = Buffer.from(String(row.session_box), "base64")
      const cipher = createDecipheriv("aes-256-gcm", mac("session", String(row.account), token), box.subarray(0, 12))
      cipher.setAuthTag(box.subarray(-16))
      const session = JSON.parse(Buffer.concat([cipher.update(box.subarray(12, -16)), cipher.final()]).toString("utf8")) as Session
      return { ...session, account: String(row.account) }
    },
    async revoke(token: string, clientId?: string) {
      await query("DELETE FROM ignite_links WHERE digest = $1 AND ($2 = '' OR client_id = $2)",
        [digest("token", token), clientId ?? ""])
    },
    async disconnect(login: string) {
      await query("DELETE FROM ignite_links WHERE account = $1", [digest("account", login)])
    }
  }
}
