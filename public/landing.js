const messages = document.querySelector(".messages")
const scenarios = document.querySelector(".scenarios")
const replay = document.querySelector("#replay")
const reduceMotion = matchMedia("(prefers-reduced-motion: reduce)")

function play() {
  observer.disconnect()
  messages.getAnimations({ subtree: true }).forEach(animation => animation.cancel())
  if (reduceMotion.matches) return

  const conversation = messages.querySelector('[aria-hidden="false"]')
  Array.from(conversation.children).forEach((line, index) => {
    const delay = index * 820
    line.animate(
      [{ opacity: 0, transform: "translateY(8px) scale(.97)" }, { opacity: 1, transform: "none" }],
      { duration: 320, delay, easing: "ease-out", fill: "backwards" }
    )
    line.querySelector(".tool .check")?.animate(
      [{ transform: "scale(0)" }, { transform: "scale(1)" }],
      { duration: 180, delay: delay + 430, fill: "backwards" }
    )
  })
}

const observer = new IntersectionObserver(([entry]) => {
  if (entry.intersectionRatio >= 0.5) play()
}, { threshold: 0.5 })
observer.observe(messages)
reduceMotion.addEventListener("change", play)

scenarios.hidden = replay.hidden = false
replay.addEventListener("click", play)
for (const button of scenarios.children) {
  button.addEventListener("click", () => {
    for (const choice of scenarios.children) {
      choice.setAttribute("aria-pressed", choice === button)
      document.getElementById(choice.getAttribute("aria-controls")).setAttribute("aria-hidden", choice !== button)
    }
    play()
  })
}

const copy = document.querySelector("#copy")
const label = copy.querySelector("span")
const url = document.querySelector("#member-url")
let reset
copy.hidden = false
copy.addEventListener("click", async () => {
  try {
    await navigator.clipboard.writeText(url.textContent)
    label.textContent = "URL copiada"
  } catch {
    window.getSelection().selectAllChildren(url)
    label.textContent = "Copiá la selección"
  }
  clearTimeout(reset)
  reset = setTimeout(() => { label.textContent = "Copiar URL" }, 3000)
})

// Keep direct links to the original documentation sections usable inside disclosures.
function openGuide(hash) {
  const section = document.getElementById(hash.slice(1))?.closest("details")
  if (section) section.open = true
}
openGuide(location.hash)
window.addEventListener("hashchange", () => openGuide(location.hash))
for (const link of document.querySelectorAll('a[href^="#"]')) {
  link.addEventListener("click", () => openGuide(link.hash))
}
