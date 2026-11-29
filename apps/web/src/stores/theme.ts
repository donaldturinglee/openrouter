import type {ColorModeWithAuto} from '@gamecrafters/base-ui/react';
import {create} from 'zustand';
import {persist} from 'zustand/middleware';

/** Persisted theme mode state (`light`, `dark`, or `auto` system mode). */
export interface ThemeStoreState {
  colorMode: ColorModeWithAuto;
  setColorMode: (mode: ColorModeWithAuto) => void;
}

/** Global persisted theme preference store. */
export const useThemeStore = create<ThemeStoreState>()(
  persist(
    (set) => ({
      colorMode: 'auto',
      setColorMode: (colorMode) => set({colorMode}),
    }),
    {
      name: 'openrouter.theme',
    },
  ),
);
