(() => {
  const tip = document.createElement('div')
  tip.className = 'ui-tooltip hidden'
  tip.setAttribute('role', 'tooltip')
  document.body.appendChild(tip)

  let host = null
  let timer = 0

  function restoreTitle(el) {
    if (!el || !el.hasAttribute('data-tip-orig')) return
    el.setAttribute('title', el.getAttribute('data-tip-orig') || '')
    el.removeAttribute('data-tip-orig')
  }

  function hide() {
    clearTimeout(timer)
    timer = 0
    tip.classList.add('hidden')
    if (host) {
      restoreTitle(host)
      host = null
    }
  }

  function showFor(el) {
    const text = el.getAttribute('data-tip-orig') ?? el.getAttribute('title')
    if (!text) return
    tip.textContent = text
    tip.style.left = '0px'
    tip.style.top = '0px'
    tip.classList.remove('hidden')

    const r = el.getBoundingClientRect()
    const tw = tip.offsetWidth
    const th = tip.offsetHeight
    const vw = window.innerWidth
    const vh = window.innerHeight
    const left = Math.max(8, Math.min(r.left + (r.width - tw) / 2, vw - tw - 8))
    const fitsBelow = r.bottom + 8 + th <= vh - 8
    const top = fitsBelow ? r.bottom + 8 : Math.max(8, r.top - th - 8)
    tip.style.left = `${Math.round(left)}px`
    tip.style.top = `${Math.round(top)}px`
  }

  document.addEventListener('mouseover', (e) => {
    const el = e.target instanceof Element ? e.target.closest('[title]') : null
    if (!el || el === host) return
    const text = el.getAttribute('title')
    if (!text) return
    hide()
    host = el
    el.setAttribute('data-tip-orig', text)
    el.removeAttribute('title')
    timer = setTimeout(() => {
      if (host === el && el.isConnected) showFor(el)
    }, 320)
  }, true)

  document.addEventListener('mouseout', (e) => {
    if (!host) return
    const related = e.relatedTarget
    if (related instanceof Node && host.contains(related)) return
    if (e.target instanceof Node && host.contains(e.target)) hide()
  }, true)

  document.addEventListener('pointerdown', hide, true)
  window.addEventListener('scroll', hide, true)
  window.addEventListener('blur', hide)
})()
