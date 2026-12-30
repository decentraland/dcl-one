import { createSlice, type PayloadAction } from '@reduxjs/toolkit';

import type { Project } from '/shared/types/projects';
import type { PublishStatus } from '/shared/types/publish-status';

import { checkPublishStatuses } from '/@/lib/publishStatus';
import { createAsyncThunk } from '/@/modules/store/thunk';

export type PublishStatusState = {
  /** By scene folder. A scene missing here was not checked yet; `null` is one that is not live. */
  byPath: Record<string, PublishStatus | null>;
};

const initialState: PublishStatusState = { byPath: {} };

/** Checks what is live of each scene. Aborting it stops the checks that are left. */
export const fetchPublishStatuses = createAsyncThunk(
  'publishStatus/fetch',
  async (projects: Project[], { dispatch, signal }) => {
    await checkPublishStatuses(
      projects,
      (path, status) => dispatch(actions.setStatus({ path, status })),
      signal,
    );
  },
);

const slice = createSlice({
  name: 'publishStatus',
  initialState,
  reducers: {
    setStatus: (
      state,
      { payload }: PayloadAction<{ path: string; status: PublishStatus | null }>,
    ) => {
      state.byPath[payload.path] = payload.status;
    },
  },
});

export const actions = { ...slice.actions, fetchPublishStatuses };
export const reducer = slice.reducer;
