import assert from 'node:assert/strict'
import test from 'node:test'
import type { DecaidDevice } from '../src/api/decaid/types.ts'
import { remainingScaleChoices, scalePickerChoices } from '../src/features/brew/scaleDiscovery.ts'

const scale = (id: string, name = 'Decent Scale'): DecaidDevice =>
  ({ type: 'scale', state: 'discovered', available: true, id, name })
const pair = [scale('a'), scale('b', 'Acaia Lunar')]
const ghosts = [scale('x', 'BlackCoffee Scale'), scale('y', 'BlackCoffee Scale')]

test('a scan with no available scales cannot open a picker from cached inventory', () => {
  assert.deepEqual(scalePickerChoices([], pair), [])
  assert.deepEqual(scalePickerChoices([], ghosts), [])
  assert.deepEqual(scalePickerChoices([{ type: 'machine', id: 'a' }], pair), [])
  const remembered = pair.map(d => ({ ...d, state: 'disconnected' as const, available: false }))
  assert.deepEqual(scalePickerChoices(remembered, pair), [])
  assert.deepEqual(scalePickerChoices(pair, remembered), [])
  assert.deepEqual(scalePickerChoices(pair, []), [])
  assert.deepEqual(scalePickerChoices(pair, [pair[0], scale('unrelated')]), [])
})

test('a pair of generic BlackCoffee matches alone is ambiguous unless a scale is preferred', () => {
  assert.deepEqual(scalePickerChoices(ghosts, ghosts), [])
  assert.deepEqual(scalePickerChoices(ghosts, ghosts, 'y').map(d => d.id), ['x', 'y'])
  const mixed = [ghosts[0], pair[0]]
  assert.deepEqual(scalePickerChoices(mixed, mixed).map(d => d.id), ['x', 'a'])
})

test('only distinct, selectable scale IDs count, including two genuine scales of the same model', () => {
  const duplicate = [scale('a'), scale('a'), scale(' '), { ...scale('sensor'), type: 'sensor' as const }]
  assert.deepEqual(scalePickerChoices(duplicate, duplicate), [])
  const sameModel = [scale('a'), scale('b'), scale('a')]
  assert.deepEqual(scalePickerChoices(sameModel, sameModel).map(d => d.id), ['a', 'b'])
  for (const state of ['connecting', 'disconnecting', 'connected'] as const) {
    assert.deepEqual(scalePickerChoices(pair, [pair[0], { ...pair[1], state }]), [])
  }
  assert.deepEqual(scalePickerChoices(pair, [...pair, { ...scale('third'), state: 'connected' }]), [])
})

test('accept discovered scales from older gateways and explicitly available disconnected scales', () => {
  const legacy = pair.map(d => ({ ...d, available: undefined }))
  const current = pair.map(d => ({ ...d, state: 'disconnected' as const }))
  assert.equal(scalePickerChoices(legacy, current).length, 2)
  assert.equal(scalePickerChoices(pair, pair.map(d => ({ ...d, state: undefined }))).length, 2)
  const uncertain = current.map(d => ({ ...d, available: undefined }))
  assert.deepEqual(scalePickerChoices(uncertain, uncertain), [])
})

test('inventory polling only removes choices and dismisses a picker that no longer offers a choice', () => {
  const three = [...pair, scale('c')]
  const open = scalePickerChoices(three, three)
  assert.equal(remainingScaleChoices(open, [...three, scale('d')]), open)
  const reduced = remainingScaleChoices(open, [...pair, scale('d')])
  assert.deepEqual(reduced.map(d => d.id), ['a', 'b'])
  const closed = remainingScaleChoices(reduced, [pair[0], { ...pair[1], available: false }])
  assert.deepEqual(closed, [])
  assert.deepEqual(remainingScaleChoices(closed, three), [])
  assert.deepEqual(remainingScaleChoices(open, []), [])
})
