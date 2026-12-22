import { createSlice } from '@reduxjs/toolkit';
import { fetchFlags } from '@dcl/feature-flags';
import type { FeatureFlagsResult } from '@dcl/feature-flags';
import type { Status } from '/shared/types/async';
import { config } from '/@/config';
import type { AppState } from '/@/modules/store';
import { createAsyncThunk } from '../thunk';
import { applyFlagOverrides } from './overrides';
import { FeatureFlag } from './types';

const APPLICATION_NAME = 'creatorhub';

export const fetchFeatureFlags = createAsyncThunk('featureFlags/fetch', async () => {
  const result = await fetchFlags({
    applicationName: APPLICATION_NAME,
    featureFlagsUrl: config.get('FEATURE_FLAGS_URL'),
  });

  return { ...result, flags: applyFlagOverrides(result.flags) };
});

export type FeatureFlagsState = {
  flags: FeatureFlagsResult['flags'];
  variants: FeatureFlagsResult['variants'];
  status: Status;
  error: string | null;
};

const initialState: FeatureFlagsState = {
  flags: {},
  variants: {},
  status: 'idle',
  error: null,
};

const slice = createSlice({
  name: 'featureFlags',
  initialState,
  reducers: {},
  extraReducers: builder => {
    builder
      .addCase(fetchFeatureFlags.pending, state => {
        state.status = 'loading';
        state.error = null;
      })
      .addCase(fetchFeatureFlags.fulfilled, (state, action) => {
        state.flags = action.payload.flags;
        state.variants = action.payload.variants;
        state.status = 'succeeded';
        state.error = action.payload.error?.message ?? null;
      })
      .addCase(fetchFeatureFlags.rejected, (state, action) => {
        state.status = 'failed';
        state.error = action.error.message ?? 'Failed to fetch feature flags';
      });
  },
});

/** @returns the Creator Fund variant's `startDate` in ms, or `null` if absent or malformed. */
export function getCreatorFundStart(state: AppState): number | null {
  const variant = state.featureFlags.variants[FeatureFlag.CREATOR_FUND];
  if (!variant?.enabled || !variant.payload) return null;
  try {
    const { startDate } = JSON.parse(variant.payload.value);
    const start = typeof startDate === 'string' ? Date.parse(startDate) : NaN;
    return Number.isNaN(start) ? null : start;
  } catch {
    return null;
  }
}

export const actions = { ...slice.actions, fetchFeatureFlags };
export const reducer = slice.reducer;
