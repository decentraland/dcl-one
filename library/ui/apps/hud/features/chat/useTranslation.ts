// The chat's translation state as React state (library/explorer-core/features/chat/translation.ts).
import { useSyncExternalStore } from 'react'
import { subscribeTranslationPrefs, subscribeTranslations, translationPrefs, translationsVersion, type TranslationPrefs } from '@explorer-core/features/chat/translation'

export function useTranslationPrefs(): TranslationPrefs {
  return useSyncExternalStore(subscribeTranslationPrefs, translationPrefs)
}

export function useTranslations(): number {
  return useSyncExternalStore(subscribeTranslations, translationsVersion)
}
