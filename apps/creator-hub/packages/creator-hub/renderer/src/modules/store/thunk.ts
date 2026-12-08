// Intermediate file: the reducers' thunks use createAsyncThunk, which needs the store's type, while
// the store imports those reducers. Defining the thunks here breaks that cycle.

import { createAsyncThunk as formerCreateAsyncThunk } from '@reduxjs/toolkit';

import type { AppDispatch, AppState } from '.';

export const createAsyncThunk = formerCreateAsyncThunk.withTypes<{
  state: AppState;
  dispatch: AppDispatch;
}>();
