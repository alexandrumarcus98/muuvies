import { createSlice, type PayloadAction } from '@reduxjs/toolkit';
import { readStoredTheme } from '@/lib/theme';
import type { ThemeMode } from '@/types/api';

interface ThemeState {
  mode: ThemeMode;
}

const initialState: ThemeState = {
  mode: readStoredTheme(),
};

const themeSlice = createSlice({
  name: 'theme',
  initialState,
  reducers: {
    setTheme(state, action: PayloadAction<ThemeMode>) {
      state.mode = action.payload;
    },
    toggleTheme(state) {
      state.mode = state.mode === 'light' ? 'dark' : 'light';
    },
  },
});

export const { setTheme, toggleTheme } = themeSlice.actions;
export default themeSlice.reducer;
