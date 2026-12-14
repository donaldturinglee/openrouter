import {create} from 'zustand';
import {persist} from 'zustand/middleware';

/** Persisted shell layout state (desktop sidebar collapsed flag). */
export interface LayoutStoreState {
  isSidebarCollapsed: boolean;
  setSidebarCollapsed: (collapsed: boolean) => void;
  toggleSidebar: () => void;
}

/** Global persisted shell layout store. */
export const useLayoutStore = create<LayoutStoreState>()(
  persist(
    (set) => ({
      isSidebarCollapsed: false,
      setSidebarCollapsed: (isSidebarCollapsed) => set({isSidebarCollapsed}),
      toggleSidebar: () =>
        set((state) => ({isSidebarCollapsed: !state.isSidebarCollapsed})),
    }),
    {
      name: 'openrouter.layout',
    },
  ),
);
