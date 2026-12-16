/**
 * Ambient background layer: interactive particle network on #bg-particles.
 *
 * Ported from resume-site/site/js/particles.js (same 80-particle motion, colors,
 * connection lines and mouse repulsion); the 40px grid lives on <body> in
 * style.css. Colors come from the theme tokens --bg-particle-a / --bg-particle-b
 * and refresh when <html data-theme> changes.
 */
(function () {
  'use strict'

  const canvas = document.getElementById('bg-particles')
  if (!canvas) return
  const ctx = canvas.getContext('2d')
  if (!ctx) return

  const root = document.documentElement
  const reduceMotion = globalThis.matchMedia
    ? globalThis.matchMedia('(prefers-reduced-motion: reduce)')
    : null

  const CONFIG = {
    particleCount: 80,
    maxDistance: 150,
    particleRadius: 2,
    connectionWidth: 0.5,
    speed: 0.3,
    mouseRadius: 120,
    color: '#00d4ff',
    colorPurple: '#a855f7',
  }

  let particles = []
  let mouseX = null
  let mouseY = null
  let animationId = 0
  let running = false
  let width = 0
  let height = 0

  function readColor(name, fallback) {
    const value = getComputedStyle(root).getPropertyValue(name).trim()
    return value || fallback
  }

  function refreshColors() {
    CONFIG.color = readColor('--bg-particle-a', '#00d4ff')
    CONFIG.colorPurple = readColor('--bg-particle-b', '#a855f7')
  }

  class Particle {
    constructor() {
      this.reset()
    }

    reset() {
      this.x = Math.random() * width
      this.y = Math.random() * height
      this.vx = (Math.random() - 0.5) * CONFIG.speed * 2
      this.vy = (Math.random() - 0.5) * CONFIG.speed * 2
      this.radius = Math.random() * CONFIG.particleRadius + 1
      this.hue = Math.random() > 0.5 ? 'blue' : 'purple'
    }

    update() {
      this.x += this.vx
      this.y += this.vy

      // Wrap around edges.
      if (this.x < -this.radius) this.x = width + this.radius
      if (this.x > width + this.radius) this.x = -this.radius
      if (this.y < -this.radius) this.y = height + this.radius
      if (this.y > height + this.radius) this.y = -this.radius

      // Mouse interaction (gentle repulsion within mouseRadius).
      if (mouseX !== null && mouseY !== null) {
        const dx = this.x - mouseX
        const dy = this.y - mouseY
        const dist = Math.sqrt(dx * dx + dy * dy)
        if (dist < CONFIG.mouseRadius) {
          const force = (CONFIG.mouseRadius - dist) / CONFIG.mouseRadius
          this.x += dx * force * 0.02
          this.y += dy * force * 0.02
        }
      }
    }

    draw() {
      const color = this.hue === 'blue' ? CONFIG.color : CONFIG.colorPurple
      ctx.beginPath()
      ctx.arc(this.x, this.y, this.radius, 0, Math.PI * 2)
      ctx.fillStyle = color
      ctx.globalAlpha = 0.6
      ctx.fill()
      ctx.globalAlpha = 1
    }
  }

  function drawConnections() {
    for (let i = 0; i < particles.length; i += 1) {
      for (let j = i + 1; j < particles.length; j += 1) {
        const p1 = particles[i]
        const p2 = particles[j]
        const dx = p1.x - p2.x
        const dy = p1.y - p2.y
        const dist = Math.sqrt(dx * dx + dy * dy)
        if (dist < CONFIG.maxDistance) {
          const alpha = (1 - dist / CONFIG.maxDistance) * 0.3
          ctx.beginPath()
          ctx.moveTo(p1.x, p1.y)
          ctx.lineTo(p2.x, p2.y)
          ctx.strokeStyle = CONFIG.color
          ctx.globalAlpha = alpha
          ctx.lineWidth = CONFIG.connectionWidth
          ctx.stroke()
          ctx.globalAlpha = 1
        }
      }
    }
  }

  function drawFrame() {
    ctx.clearRect(0, 0, width, height)
    for (const particle of particles) {
      particle.update()
      particle.draw()
    }
    drawConnections()
  }

  function animate() {
    animationId = 0
    if (!running || document.hidden) return
    if (reduceMotion?.matches) {
      drawFrame()
      return
    }
    drawFrame()
    animationId = requestAnimationFrame(animate)
  }

  function start() {
    if (running) return
    running = true
    if (reduceMotion?.matches) {
      drawFrame()
      return
    }
    if (!animationId) animate()
  }

  function stop() {
    running = false
    if (animationId) cancelAnimationFrame(animationId)
    animationId = 0
  }

  function seed() {
    particles = []
    for (let i = 0; i < CONFIG.particleCount; i += 1) particles.push(new Particle())
  }

  function resize() {
    const rect = canvas.getBoundingClientRect()
    width = Math.max(1, Math.round(rect.width || window.innerWidth || 1))
    height = Math.max(1, Math.round(rect.height || window.innerHeight || 1))
    // Cap DPR at 2 so the soft dots stay crisp without paying 3x fill cost.
    const dpr = Math.min(globalThis.devicePixelRatio || 1, 2)
    canvas.width = Math.round(width * dpr)
    canvas.height = Math.round(height * dpr)
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0)
    if (!particles.length) {
      seed()
    } else {
      // Keep particles inside the new bounds instead of waiting for them to wrap.
      for (const particle of particles) {
        if (particle.x > width) particle.x = Math.random() * width
        if (particle.y > height) particle.y = Math.random() * height
      }
    }
    if (reduceMotion?.matches && running) drawFrame()
  }

  // Pointer tracking (canvas is fixed full-viewport, so client coords == canvas coords).
  document.addEventListener('mousemove', (event) => {
    const rect = canvas.getBoundingClientRect()
    mouseX = event.clientX - rect.left
    mouseY = event.clientY - rect.top
  })
  document.addEventListener('mouseleave', () => {
    mouseX = null
    mouseY = null
  })
  document.addEventListener('touchmove', (event) => {
    const touch = event.touches[0]
    if (!touch) return
    const rect = canvas.getBoundingClientRect()
    mouseX = touch.clientX - rect.left
    mouseY = touch.clientY - rect.top
  }, { passive: true })
  document.addEventListener('touchend', () => {
    mouseX = null
    mouseY = null
  })

  // Theme switches change the CSS tokens; re-read them without restarting physics.
  const observer = new MutationObserver(() => {
    refreshColors()
    if (reduceMotion?.matches && running) drawFrame()
  })
  observer.observe(root, { attributes: true, attributeFilter: ['data-theme'] })

  // Pause when the window is in the background.
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) {
      if (animationId) cancelAnimationFrame(animationId)
      animationId = 0
    } else if (running) {
      animationId = 0
      animate()
    }
  })

  if (reduceMotion?.addEventListener) {
    reduceMotion.addEventListener('change', () => {
      if (animationId) {
        cancelAnimationFrame(animationId)
        animationId = 0
      }
      if (reduceMotion.matches) {
        if (running) drawFrame()
      } else if (running && !document.hidden) {
        animate()
      }
    })
  }

  window.addEventListener('resize', resize)

  function init() {
    refreshColors()
    resize()
    start()
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init)
  } else {
    init()
  }

  globalThis.FixpointParticles = {
    setEnabled(enabled) {
      if (enabled) start()
      else stop()
    },
    burst() {
      const cx = width / 2
      const cy = height / 2
      for (const p of particles) {
        const dx = p.x - cx || (Math.random() - 0.5)
        const dy = p.y - cy || (Math.random() - 0.5)
        const dist = Math.hypot(dx, dy) || 1
        p.vx = (dx / dist) * 3.8 + (Math.random() - 0.5) * 1.2
        p.vy = (dy / dist) * 3.8 + (Math.random() - 0.5) * 1.2
      }
      if (running && reduceMotion?.matches) drawFrame()
    },
  }
})()
