/**
 * Makes the hover highlight of list rows, cover cards and menu items (.hover-row in index.css) glide
 * from the last hovered one to the next one, in any direction. The highlight is each row's own
 * ::before, so it scrolls with the row and works without JS; this only animates it in from where
 * the last one was.
 */

const DURATION_MS = 200
const EASING = 'cubic-bezier(0.23, 1, 0.32, 1)'
/** Leaving a row for longer than this (its fade out) makes the next highlight fade in in place */
const GAP_MS = 150

let current: HTMLElement | null = null
let leftAt = 0
let lastX = NaN
let lastY = NaN
let glide: Animation | null = null

/** The scroll area or floating menu an element is in; the highlight only glides within one */
function surfaceOf(el: HTMLElement): Element | null {
  for (let p = el.parentElement; p; p = p.parentElement) {
    const { overflowY, position } = getComputedStyle(p)
    if (position === 'fixed' || /auto|scroll/.test(overflowY)) return p
  }
  return null
}

function glideBetween(from: HTMLElement, to: HTMLElement) {
  // Where the highlight is right now, which may be mid-glide
  const style = getComputedStyle(from, '::before')
  const opacity = Number(style.opacity)
  const offset = style.translate === 'none' ? [] : style.translate.split(' ').map(parseFloat)
  const fromRect = from.getBoundingClientRect()
  // Computed styles are live, so read these before the glide is cancelled
  const x = fromRect.left + parseFloat(style.left) + (offset[0] ?? 0)
  const y = fromRect.top + parseFloat(style.top) + (offset[1] ?? 0)
  const { width, height } = style

  glide?.cancel()
  const toRect = to.getBoundingClientRect()
  // Copied for the same reason; the highlight can be larger than its row (.hover-card)
  const end = getComputedStyle(to, '::before')
  const endSize = { width: end.width, height: end.height }
  const start = {
    translate: `${x - toRect.left - parseFloat(end.left)}px ${y - toRect.top - parseFloat(end.top)}px`,
    width,
    height,
  }

  // The old row's own fade out would show a second highlight
  from.animate({ opacity: [0, 0] }, { duration: GAP_MS, pseudoElement: '::before' })
  glide = to.animate(
    [
      { ...start, opacity },
      { opacity: 1, offset: 0.5 },
      { translate: '0px 0px', ...endSize, opacity: 1 },
    ],
    { duration: DURATION_MS, easing: EASING, pseudoElement: '::before' }
  )
}

function handlePointerOver(e: PointerEvent) {
  if (e.pointerType !== 'mouse') return
  // Rows scrolling under a still pointer change the hovered row too; those shouldn't glide
  const moved = e.clientX !== lastX || e.clientY !== lastY
  lastX = e.clientX
  lastY = e.clientY

  const row = e.target instanceof Element ? e.target.closest<HTMLElement>('.hover-row') : null
  const now = performance.now()
  if (!row) {
    if (current && !leftAt) leftAt = now
    return
  }
  const previous = current
  const recent = !leftAt || now - leftAt < GAP_MS
  current = row
  leftAt = 0
  if (!previous || previous === row || !recent || !moved || !previous.isConnected) return
  if (window.matchMedia('(prefers-reduced-motion: reduce)').matches) return
  if (surfaceOf(previous) !== surfaceOf(row)) return
  glideBetween(previous, row)
}

export function initHoverGlide() {
  document.addEventListener('pointerover', handlePointerOver, { passive: true })
  document.documentElement.addEventListener('pointerleave', () => { current = null })
}
