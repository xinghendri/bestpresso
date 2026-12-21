import test from 'node:test'
import assert from 'node:assert/strict'
import { trackUserPresence } from '../src/features/brew/userPresence.ts'

function setup() {
  const listeners = new Map<string, (event: Partial<Event>) => void>()
  const state = { hidden: false, connectedAndAwake: true, time: 0, calls: 0,
    addEventListener: listeners.set.bind(listeners), removeEventListener: listeners.delete.bind(listeners) }
  const stop = trackUserPresence(state as unknown as Document, () => state.connectedAndAwake,
    async () => { state.calls++; if (state.calls === 1) throw new Error('offline') }, () => state.time)
  const fire = (type: string, props = {}) => listeners.get(type)?.({ type, isTrusted: true, ...props })
  return { state, stop, fire }
}

test('presence throttles across input types and recovers after a failed request without retrying', () => {
  const { state, fire, stop } = setup()
  fire('pointerdown')
  state.time = 29_999
  fire('wheel')
  assert.equal(state.calls, 1)
  state.time++
  fire('keydown')
  assert.equal(state.calls, 2)
  stop()
  state.time += 60_000
  fire('pointerdown')
  assert.equal(state.calls, 2)
})

test('no heartbeat for sleep, disconnect, hidden pages, synthetic events or idle activity', () => {
  const { state, fire } = setup()
  state.connectedAndAwake = false
  fire('pointerdown')
  state.connectedAndAwake = true
  state.hidden = true
  fire('wheel')
  state.hidden = false
  fire('pointerdown', { isTrusted: false })
  fire('keydown', { repeat: true })
  for (const type of ['focus', 'scroll', 'pointermove', 'visibilitychange', 'message']) fire(type)
  assert.equal(state.calls, 0)
  fire('wheel')
  assert.equal(state.calls, 1)
})
