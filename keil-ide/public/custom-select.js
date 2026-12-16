(() => {
  const valueDesc = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value')
  const indexDesc = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'selectedIndex')
  const widgets = new Map()
  let active = null

  const menu = document.createElement('div')
  menu.className = 'cselect-menu hidden'
  menu.setAttribute('role', 'listbox')
  document.body.appendChild(menu)

  function syncWidget(select) {
    const w = widgets.get(select)
    if (!w) return
    const opt = select.options[select.selectedIndex] ?? select.options[0]
    w.label.textContent = opt ? opt.textContent : ''
    w.btn.disabled = !!select.disabled
    w.btn.title = select.title || ''
    w.btn.classList.toggle('is-open', active === select)
  }

  function closeMenu() {
    if (!active) return
    const prev = active
    active = null
    menu.classList.add('hidden')
    menu.replaceChildren()
    syncWidget(prev)
  }

  function positionMenu(btn) {
    const rect = btn.getBoundingClientRect()
    const vw = window.innerWidth
    const vh = window.innerHeight
    const minW = Math.max(rect.width, 130)
    menu.style.minWidth = `${Math.min(minW, vw - 16)}px`
    menu.style.maxWidth = `${Math.min(Math.max(rect.width * 1.6, 260), vw - 16)}px`
    menu.style.left = '0px'
    menu.style.top = '0px'
    menu.classList.remove('hidden')

    const mh = menu.offsetHeight
    const mw = menu.offsetWidth
    const spaceBelow = vh - rect.bottom - 8
    const spaceAbove = rect.top - 8
    const openUp = spaceBelow < mh && spaceAbove > spaceBelow
    const top = openUp ? Math.max(8, rect.top - mh - 4) : Math.min(vh - mh - 8, rect.bottom + 4)
    const left = Math.max(8, Math.min(rect.left, vw - mw - 8))
    menu.style.top = `${top}px`
    menu.style.left = `${left}px`
  }

  function openMenu(select) {
    if (select.disabled) return
    if (active === select) {
      closeMenu()
      return
    }
    closeMenu()
    active = select
    const w = widgets.get(select)
    if (!w) return
    menu.replaceChildren()

    const opts = [...select.options]
    if (!opts.length) {
      const empty = document.createElement('div')
      empty.className = 'cselect-empty'
      empty.textContent = '—'
      menu.appendChild(empty)
    } else {
      opts.forEach((opt, idx) => {
        const item = document.createElement('button')
        item.type = 'button'
        item.className = 'cselect-opt'
        item.setAttribute('role', 'option')
        const selected = idx === select.selectedIndex
        if (selected) item.classList.add('selected')
        if (opt.disabled) item.disabled = true
        item.setAttribute('aria-selected', selected ? 'true' : 'false')

        const txt = document.createElement('span')
        txt.className = 'cselect-opt-text'
        txt.textContent = opt.textContent

        const check = document.createElement('span')
        check.className = 'cselect-opt-check'
        check.textContent = selected ? '✓' : ''

        item.append(txt, check)
        item.onclick = (e) => {
          e.stopPropagation()
          if (opt.disabled) return
          const changed = select.selectedIndex !== idx
          indexDesc.set.call(select, idx)
          syncWidget(select)
          closeMenu()
          if (changed) select.dispatchEvent(new Event('change', { bubbles: true }))
        }
        menu.appendChild(item)
      })
    }

    syncWidget(select)
    positionMenu(w.btn)
    const selectedEl = menu.querySelector('.cselect-opt.selected')
    if (selectedEl) selectedEl.scrollIntoView({ block: 'nearest' })
  }

  function enhance(select) {
    if (widgets.has(select) || select.multiple || Number(select.size) > 1) return

    const btn = document.createElement('button')
    btn.type = 'button'
    btn.className = 'cselect-btn'
    btn.setAttribute('aria-haspopup', 'listbox')

    const label = document.createElement('span')
    label.className = 'cselect-label'

    const arrow = document.createElementNS('http://www.w3.org/2000/svg', 'svg')
    arrow.setAttribute('class', 'cselect-arrow')
    arrow.setAttribute('viewBox', '0 0 12 12')
    arrow.setAttribute('fill', 'none')
    arrow.setAttribute('aria-hidden', 'true')
    const path = document.createElementNS('http://www.w3.org/2000/svg', 'path')
    path.setAttribute('d', 'M3 4.5L6 7.5L9 4.5')
    path.setAttribute('stroke', 'currentColor')
    path.setAttribute('stroke-width', '1.4')
    path.setAttribute('stroke-linecap', 'round')
    path.setAttribute('stroke-linejoin', 'round')
    arrow.appendChild(path)

    btn.append(label, arrow)
    select.classList.add('cselect-native')
    select.tabIndex = -1
    select.insertAdjacentElement('afterend', btn)

    widgets.set(select, { btn, label })
    syncWidget(select)

    btn.addEventListener('click', (e) => {
      e.preventDefault()
      e.stopPropagation()
      openMenu(select)
    })

    select.addEventListener('change', () => syncWidget(select))
    new MutationObserver(() => syncWidget(select)).observe(select, {
      childList: true,
      subtree: true,
      characterData: true,
      attributes: true,
      attributeFilter: ['disabled', 'title'],
    })
  }

  Object.defineProperty(HTMLSelectElement.prototype, 'value', {
    configurable: true,
    get() { return valueDesc.get.call(this) },
    set(v) {
      valueDesc.set.call(this, v)
      syncWidget(this)
    },
  })

  Object.defineProperty(HTMLSelectElement.prototype, 'selectedIndex', {
    configurable: true,
    get() { return indexDesc.get.call(this) },
    set(v) {
      indexDesc.set.call(this, v)
      syncWidget(this)
    },
  })

  document.querySelectorAll('select').forEach(enhance)
  new MutationObserver((mutations) => {
    for (const m of mutations) {
      for (const node of m.addedNodes) {
        if (!(node instanceof Element)) continue
        if (node.tagName === 'SELECT') enhance(node)
        else node.querySelectorAll?.('select').forEach(enhance)
      }
    }
  }).observe(document.body, { childList: true, subtree: true })

  document.addEventListener('pointerdown', (e) => {
    if (!active) return
    const w = widgets.get(active)
    if (menu.contains(e.target) || w?.btn.contains(e.target)) return
    closeMenu()
  }, true)

  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && active) {
      const w = widgets.get(active)
      closeMenu()
      w?.btn.focus()
    }
  })

  window.addEventListener('resize', closeMenu)
  window.addEventListener('scroll', (e) => {
    if (active && !menu.contains(e.target)) closeMenu()
  }, true)
})()
