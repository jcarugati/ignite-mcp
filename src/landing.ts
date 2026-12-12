const icon = (path: string) =>
  `<svg aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="${path}"/></svg>`

export const externalIcon = icon("M5 19 19 5M6 5h13v13")
const calendar = "M3 6q0-2 2-2h14q2 0 2 2v14q0 2-2 2H5q-2 0-2-2ZM7 2v4m10-4v4M3 10h18"
const examples = [
  {
    label: "Reservar",
    icon: icon(calendar + "M8 16l3 3 5-6"),
    question: "¿Hay lugar mañana a las 18?",
    read: "list_schedule",
    reply: "Sí, quedan 3 lugares. ¿Te reservo uno?",
    confirmation: "Sí, reservame a las 18.",
    write: "book_slot",
    result: "Reserva confirmada",
    detail: "Mañana a las 18:00 · Ignite Barbell"
  },
  {
    label: "Cancelar",
    icon: icon(calendar + "M10 14l4 4m0-4-4 4"),
    question: "¿Qué turno tengo mañana?",
    read: "list_my_bookings",
    reply: "Tenés uno a las 18. ¿Lo querés cancelar?",
    confirmation: "Sí, cancelá el de las 18.",
    write: "cancel_booking",
    result: "Reserva cancelada",
    detail: "Mañana a las 18:00 · Ignite Barbell"
  },
  {
    label: "Check-in",
    icon: icon("M3 8V5q0-2 2-2h3m8 0h3q2 0 2 2v3m0 8v3q0 2-2 2h-3m-8 0H5q-2 0-2-2v-3m0-4h18"),
    question: "Ya llegué al gimnasio.",
    reply: "Tu código ya está vinculado. ¿Confirmás el ingreso?",
    confirmation: "Sí, registrá mi ingreso.",
    write: "check_in",
    result: "Ingreso registrado",
    detail: "Hoy a las 17:25 · Ignite Barbell"
  }
]

const check = `<span class="check">${icon("M5 12l5 5 9-10")}</span>`
const tool = (name: string) => `<li class="tool">
  <svg aria-hidden="true" viewBox="0 0 16 20" fill="currentColor"><path d="M9 0h5L9 8h6L3 20l3-9H1z"/></svg>
  <span class="sr-only">Herramienta MCP </span><code>${name}</code>${check}
</li>`
const sent = (message: string, time: string) => `<li class="bubble sent">
  <span class="sr-only">Vos </span>${message}
  <span class="time" aria-hidden="true">${time} ${icon("M1 13l4 4L16 5M9 15l2 2L23 5")}</span>
</li>`

const conversations = examples.map((example, index) => `
  <ol id="demo-${example.write}" aria-label="${example.label}" aria-hidden="${index !== 0}">
    ${sent(example.question, "17:24")}
    ${example.read ? tool(example.read) : ""}
    <li class="bubble"><span class="sr-only">Ignite </span>${example.reply}<span class="time" aria-hidden="true">17:24</span></li>
    ${sent(example.confirmation, "17:25")}
    ${tool(example.write)}
    <li class="bubble result">
      <strong>${check}${example.result}</strong>
      ${example.detail}<span class="time" aria-hidden="true">17:25</span>
    </li>
  </ol>`).join("")

const scenarios = examples.map((example, index) => `
  <button aria-controls="demo-${example.write}" aria-pressed="${index === 0}">${example.icon}${example.label}</button>`).join("")

export const landing = (safeMemberOrigin: string, repository: string) => `
  <div class="cover">
    <header class="wrap masthead">
      <a class="brand" href="#"><img src="/flame.webp" alt=""><span>Ignite <em>MCP</em></span></a>
      <nav aria-label="Secciones">
        <a href="#conectar">Cómo conectar</a>
        <a href="#tools">Herramientas</a>
        <a href="#docs">Documentación</a>
      </nav>
      <a class="github" href="${repository}">
        <svg aria-hidden="true" viewBox="0 0 24 24" fill="currentColor"><path d="M12 .3a12 12 0 0 0-3.8 23.38c.6.11.82-.26.82-.58v-2.24c-3.34.73-4.04-1.42-4.04-1.42-.55-1.39-1.34-1.76-1.34-1.76-1.09-.75.08-.73.08-.73 1.21.08 1.84 1.24 1.84 1.24 1.07 1.84 2.81 1.31 3.5 1 .11-.78.42-1.31.76-1.61-2.67-.3-5.47-1.33-5.47-5.93 0-1.31.47-2.38 1.24-3.22-.13-.31-.54-1.52.12-3.17 0 0 1.01-.32 3.3 1.23a11.5 11.5 0 0 1 6 0c2.29-1.55 3.3-1.23 3.3-1.23.66 1.65.25 2.86.12 3.17.77.84 1.24 1.91 1.24 3.22 0 4.61-2.81 5.62-5.48 5.92.43.38.81 1.1.81 2.22v3.31c0 .32.21.7.82.58A12 12 0 0 0 12 .3Z"/></svg>
        GitHub ${externalIcon}
      </a>
    </header>
    <div class="wrap hero">
      <div class="intro">
        <h1>Tu gimnasio, <em>en un chat.</em></h1>
        <p>Conectá tu agente de IA con Ignite Barbell para consultar horarios, reservar clases y registrar tu ingreso.</p>
        <div class="actions">
          <a class="primary" href="#conectar">Conectar mi cuenta ${icon("M3 12h18m-8-8 8 8-8 8")}</a>
          <a href="#members">${icon("M12 5C9 3 5 3 1 5v16c4-2 8-2 11 0 3-2 7-2 11 0V5c-4-2-8-2-11 0Zm0 0v16")} Ver guía</a>
        </div>
      </div>
      <section class="demo" aria-label="Ejemplo de chat simulado con Ignite MCP">
        <header>
          <img src="/flame.webp" alt="">
          <div><strong>Ignite</strong><span class="online">en línea</span></div>
          <span class="demo-label">Demo</span>
          <button hidden id="replay" aria-label="Repetir animación" title="Repetir animación">${icon("M21 5v6h-6M21 11a9 9 0 1 0-.5 5")}</button>
        </header>
        <div class="messages" aria-live="polite" aria-atomic="true">${conversations}</div>
        <div hidden class="scenarios" role="group" aria-label="Elegí un ejemplo">${scenarios}</div>
      </section>
    </div>
  </div>

  <section class="wrap connect" id="conectar">
    <h2>Cómo conectar</h2>
    <ol>
      <li><strong>Agregá Ignite MCP</strong>Usá la URL de esta integración no oficial en un cliente compatible con MCP y OAuth.</li>
      <li><strong>Vinculá tu cuenta</strong>Ingresá tu clave de Gimnasys solo si confiás en el operador que la recibe. Nunca la envíes por chat.</li>
      <li><strong>Pedí tu primer turno</strong>Probá con “¿Qué horarios hay mañana?”. Confirmá cada reserva, cancelación o ingreso.</li>
    </ol>
    <div class="endpoint">
      <code id="member-url">${safeMemberOrigin}/api/linked</code>
      <button hidden id="copy">${icon("M8 10q0-2 2-2h10q2 0 2 2v10q0 2-2 2H10q-2 0-2-2ZM16 5V4q0-2-2-2H4Q2 2 2 4v10q0 2 2 2h1")}<span>Copiar URL</span></button>
      <span id="copy-status" class="sr-only" role="status"></span>
    </div>
    <a href="${safeMemberOrigin}/api/disconnect">Desvincular mi cuenta ${externalIcon}</a>
  </section>`
