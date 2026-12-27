export const escapeHtml = (s: string) => s.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;")
  .replaceAll('"', "&quot;").replaceAll("'", "&#39;")

export const page = (title: string, body: string, status = 200) => new Response(`<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${title} · Ignite MCP</title>
<style>
* { box-sizing: border-box }
body { margin: 0; background: #f5f5f1; color: #192623; font: 1rem/1.5 system-ui, sans-serif }
main { max-width: 30rem; margin: 5vh auto; padding: 1.75rem; background: white; border-top: 5px solid #006b54 }
header { font-weight: 750; color: #006b54; letter-spacing: .08em; font-size: .8rem }
h1 { font-size: 1.65rem; line-height: 1.2; margin: .65rem 0 }
p { margin: .7rem 0; overflow-wrap: anywhere }
aside { background: #eef5f1; padding: .85rem; font-size: .9rem }
label { display: block; font-weight: 600; margin-top: 1rem }
input, button { font: inherit; border-radius: .4rem; width: 100%; padding: .65rem; border: 1px solid #7a8482 }
input { margin-top: .25rem }
button { cursor: pointer; font-weight: 650; color: white; background: #006b54; border: 0; margin-top: 1.2rem }
button.secondary { color: #354841; background: #eff1ee; margin-top: .5rem }
:focus-visible { outline: 3px solid #1765bf; outline-offset: 2px }
@media (max-width: 520px) { main { margin: 0 auto; padding: 1.25rem } body { background: white } }
</style>
</head>
<body><main><header>IGNITE MCP</header><h1>${title}</h1>${body}</main></body></html>`, {
  status, headers: { "content-type": "text/html; charset=utf-8" }
})

export function loginPage(csrf: string, client: string | undefined, callback: string) {
  const title = client ? "Link your Ignite account" : "Disconnect your account"
  return page(title, `
    ${client
      ? `<p><strong>${escapeHtml(client)}</strong> (${escapeHtml(callback)}) will be able to read your bookings, schedule, credits, payment summary, notifications and news, and book or cancel classes on your behalf.</p>
         <p>Approve each change separately in your client. Linking replaces its previous access for this login.</p>`
      : "<p>Sign in to revoke all linked clients for this Gimnasys login. Existing bookings stay unchanged.</p>"}
    <aside>This independent service receives your password and sends it to Gimnasys to verify your own account. Only continue if you trust this operator. Your password is never saved.${client ? " The encrypted session allows access for up to one hour." : ""}</aside>
    <form action="/api/authorize" method="post">
      <input type="hidden" name="csrf" value="${csrf}">
      <label for="username">Gimnasys username</label>
      <input id="username" name="username" autocomplete="username" autocapitalize="none" spellcheck="false" maxlength="254" required>
      <label for="password">Gimnasys password</label>
      <input id="password" name="password" type="password" autocomplete="current-password" maxlength="1024" required>
      ${client ? `<label for="entrance">Your entrance code (optional)</label>
      <input id="entrance" name="entrance" type="password" autocomplete="off" maxlength="512" pattern="(?!.*://).*" title="Enter only the code, not the full link" aria-describedby="hint">
      <p id="hint">Enter only the code from your gym QR to enable attendance check-in. It is encrypted with this session. Leave blank to disable.</p>` : ""}
      <button name="decision" value="approve">${client ? "Sign in and allow access" : "Sign in and disconnect"}</button>
      <button class="secondary" name="decision" value="deny" formnovalidate>Cancel</button>
    </form>`)
}
