import { createSlice } from '@reduxjs/toolkit';

import { toLocale, type Locale } from '/shared/types/translation';

import { getWorkspace, updateSettings } from '../workspace/thunks';
import type { TranslationKeys } from './types';
import * as utils from './utils';

// state
export type TranslationState = {
  keys: TranslationKeys;
  locale: Locale;
};

// Main names the stored language on the URL of every window, so the first render already has it.
const initialLocale = toLocale(new URLSearchParams(window.location.search).get('locale'));

export const initialState: TranslationState = {
  keys: utils.getKeys(initialLocale),
  locale: initialLocale,
};

function setLocale(state: TranslationState, language: unknown) {
  const locale = toLocale(language);
  if (locale === state.locale) return;
  state.locale = locale;
  state.keys = utils.getKeys(locale);
}

// slice
export const slice = createSlice({
  name: 'translation',
  initialState,
  reducers: {},
  extraReducers: builder => {
    builder
      .addCase(getWorkspace.fulfilled, (state, { payload }) =>
        setLocale(state, payload.settings.language),
      )
      .addCase(updateSettings.fulfilled, (state, { meta }) => {
        if ('language' in meta.arg) setLocale(state, meta.arg.language);
      });
  },
  selectors: {
    getLocale: state => state.locale,
    getKeys: state => state.keys,
  },
});

// exports
export const actions = { ...slice.actions };
export const reducer = slice.reducer;
export const selectors = { ...slice.selectors };
