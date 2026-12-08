// Nearby voice preferences on this device. The engine's `Hear Nearby Voice` setting owns hearing; a stored off choice is handed over once.

import { getPref, PREF, setPref } from '../../lib/prefs'

const DISABLED_KEY = PREF.voiceDisabled
const VOLUME_KEY = PREF.voiceVolume
const USED_KEY = PREF.voiceUsed

const read = getPref
const write = setPref

/** When stored "hear others" is off, returns the Voice volume to give back to the engine, else null. Answers once. */
export function takeStoredHearingOff(): number | null {
  if (read(DISABLED_KEY) !== 'true') return null
  write(DISABLED_KEY, 'false')
  const v = Number(read(VOLUME_KEY))
  return Number.isFinite(v) && v > 0 ? v : 100
}

export function markVoiceUsed(): void {
  write(USED_KEY, 'true')
}
