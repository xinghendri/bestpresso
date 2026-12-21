// Leading edge only. Never schedule a delayed heartbeat after the user leaves.
export function trackUserPresence(target: Document, awakeAndConnected: () => boolean, send: () => Promise<void>, now = () => performance.now()) {
  let lastSent = -Infinity
  const onInput = (event: Event) => {
    if (!event.isTrusted || target.hidden || !awakeAndConnected()) return
    if (event.type === 'keydown' && (event as KeyboardEvent).repeat) return
    const time = now()
    if (time - lastSent < 30_000) return
    lastSent = time
    // Presence is best effort. Older gateways and network failures must never block input.
    void send().catch(() => {})
  }
  const events = ['pointerdown', 'keydown', 'wheel']
  for (const type of events) target.addEventListener(type, onInput, { capture: true, passive: true })
  return () => {
    for (const type of events) target.removeEventListener(type, onInput, true)
  }
}
