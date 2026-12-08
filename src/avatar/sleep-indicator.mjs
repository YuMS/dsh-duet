/** A local presentation cue shared by the web and native companion renderer. */
export function mountSleepIndicator(root) {
  const previousPosition = root.style.position
  const positioned = getComputedStyle(root).position === 'static'
  if (positioned) root.style.position = 'relative'
  const badge = document.createElement('span')
  badge.dataset.duetAvatarSleep = ''
  badge.setAttribute('aria-hidden', 'true')
  badge.style.cssText = 'position:absolute;left:68%;top:8%;width:24%;height:18%;pointer-events:none;user-select:none;z-index:2;color:#a6cee9;text-shadow:0 1px 2px #15314b99,0 0 6px #fff5;font-family:system-ui,sans-serif;font-weight:650;line-height:1'
  badge.hidden = true
  badge.style.display = 'none'
  const letters = [0, 1, 2].map(index => {
    const letter = document.createElement('span')
    letter.textContent = 'z'
    letter.style.cssText = `position:absolute;left:${index * 30}%;bottom:${index * 28}%;font-size:${11 + index * 3}px;opacity:${0.65 + index * 0.12}`
    badge.append(letter)
    return letter
  })
  const wakingBadge = document.createElement('span')
  wakingBadge.dataset.duetAvatarWaking = ''
  wakingBadge.setAttribute('aria-hidden', 'true')
  wakingBadge.style.cssText = 'position:absolute;left:68%;top:9%;width:22px;height:22px;pointer-events:none;user-select:none;z-index:2;color:#8ec6ed;align-items:center;justify-content:center;filter:drop-shadow(0 1px 2px #15314b99)'
  wakingBadge.innerHTML = '<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><circle cx="12" cy="12" r="8" stroke-opacity="0.28"/><path d="M12 4a8 8 0 0 1 8 8"/></svg>'
  wakingBadge.hidden = true
  wakingBadge.style.display = 'none'
  root.append(badge, wakingBadge)
  let stateKey = 'awake', animations = []
  return {
    update(value) {
      const isSleeping = value?.mode === 'online' && value.sleeping === true
      const isWaking = isSleeping && value.waking === true
      const isSpeaking = value?.speaking === true || (Number(value?.rms) || 0) > 0.01
      const nextKey = !isSleeping ? 'awake' : isWaking ? 'waking' : isSpeaking ? 'speaking' : 'sleeping'
      if (nextKey === stateKey) return
      stateKey = nextKey
      const showZzz = nextKey === 'sleeping' || nextKey === 'speaking'
      badge.hidden = !showZzz
      badge.style.display = showZzz ? '' : 'none'
      badge.style.opacity = nextKey === 'speaking' ? '0.78' : '1'
      wakingBadge.hidden = nextKey !== 'waking'
      wakingBadge.style.display = nextKey === 'waking' ? 'flex' : 'none'
      root.toggleAttribute('data-duet-sleeping', isSleeping)
      root.toggleAttribute('data-duet-waking', isWaking)
      for (const animation of animations) animation.cancel()
      animations = []
      const reduced = Boolean(globalThis.matchMedia?.('(prefers-reduced-motion: reduce)').matches)
      if (showZzz && !reduced) {
        animations = letters.map((letter, index) => letter.animate?.([
          { transform: 'translateY(2px)', opacity: 0.5 },
          { transform: 'translateY(-3px)', opacity: 1 },
          { transform: 'translateY(2px)', opacity: 0.5 },
        ], { duration: 2600, delay: index * 260, iterations: Infinity, easing: 'ease-in-out' })).filter(Boolean)
      } else if (nextKey === 'waking' && !reduced) {
        const spin = wakingBadge.firstElementChild?.animate?.([
          { transform: 'rotate(0deg)' },
          { transform: 'rotate(360deg)' },
        ], { duration: 1100, iterations: Infinity, easing: 'linear' })
        if (spin) animations.push(spin)
      }
    },
    dispose() {
      for (const animation of animations) animation.cancel()
      badge.remove()
      wakingBadge.remove()
      root.removeAttribute('data-duet-sleeping')
      root.removeAttribute('data-duet-waking')
      if (positioned && root.style.position === 'relative') root.style.position = previousPosition
    },
  }
}
