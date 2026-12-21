import type { DecaidDevice } from '../../api/decaid/types.ts'
import type { AvailableScale } from '../../domain/brewing.ts'

export interface ScaleScan {
  scanned: DecaidDevice[]
  devices: DecaidDevice[]
}

function selectableScale(device: DecaidDevice): device is DecaidDevice & { id: string } {
  if (device.type !== 'scale' || !device.id?.trim() || device.available === false) return false
  // Older gateways can report discovery without an availability flag.
  return device.state === 'discovered' ||
    (device.available === true && (device.state === 'disconnected' || device.state === undefined))
}

function pickerChoices(choices: AvailableScale[], preferredId?: string | null): AvailableScale[] {
  if (choices.length < 2) return []
  // Decaid maps any BLE name starting with "black" to "BlackCoffee Scale".
  // Don't interrupt Home for only these ambiguous matches. The full device
  // list remains available in Settings, including genuine BlackCoffee scales.
  if (choices.every(d => d.id !== preferredId && /^BlackCoffee(?: Scale)?$/i.test(d.name))) return []
  return choices
}

export function scalePickerChoices(scanned: DecaidDevice[], devices: DecaidDevice[], preferredId?: string | null) {
  if (!Array.isArray(scanned) || devices.some(d => d.type === 'scale' && d.state === 'connected')) return []
  const found = new Map(scanned.filter(selectableScale).map(d => [d.id, d.name?.trim()]))
  const choices = new Map<string, AvailableScale>()
  for (const device of devices) {
    if (!selectableScale(device) || !found.has(device.id)) continue
    choices.set(device.id, { id: device.id, name: device.name?.trim() || found.get(device.id) || '' })
  }
  return pickerChoices([...choices.values()], preferredId)
}

// Polls can remove options from an open picker, never introduce new ones.
export function remainingScaleChoices(current: AvailableScale[], devices: DecaidDevice[], preferredId?: string | null) {
  if (!current.length) return current
  const available = new Set(devices.filter(selectableScale).map(d => d.id))
  const remaining = current.filter(d => available.has(d.id))
  return pickerChoices(remaining.length === current.length ? current : remaining, preferredId)
}
