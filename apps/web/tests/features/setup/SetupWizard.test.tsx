import {fireEvent, render, screen, waitFor} from '@testing-library/react';
import {RouterProvider, createMemoryRouter} from 'react-router';
import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';

import {resetSetupPrecheckForTests} from '@/features/setup/api';
import {buildRoutes} from '@/router';
import {useLocaleStore} from '@/stores/locale';
import {api} from '@/utilities/http';

describe('Setup wizard (/setup) and global route pre-check', () => {
  let initialized = false;
  let capturedPostBody: unknown = null;

  beforeEach(() => {
    initialized = false;
    capturedPostBody = null;
    resetSetupPrecheckForTests();
    useLocaleStore.getState().setLanguage('en');

    vi.spyOn(api, 'get').mockImplementation((async (url: string) => {
      if (url === '/api/setup') {
        return {
          data: {
            success: true,
            data: initialized
              ? {status: true, root_init: false, database_type: ''}
              : {status: false, root_init: false, database_type: 'postgres'},
          },
        };
      }
      if (url === '/api/status') {
        return {
          data: {
            success: true,
            message: '',
            data: {
              system_name: 'openrouter',
              version: 'v0.0.1',
              setup: initialized,
            },
          },
        };
      }
      if (url === '/api/home_page_content') {
        return {
          data: {
            success: true,
            message: '',
            data: '',
          },
        };
      }
      return {data: {success: true, data: null}};
    }) as typeof api.get);

    vi.spyOn(api, 'post').mockImplementation((async (
      url: string,
      body?: unknown,
    ) => {
      if (url === '/api/setup') {
        capturedPostBody = body;
        initialized = true;
        return {
          data: {
            success: true,
            message: 'System initialized successfully',
            message_key: 'System initialized successfully',
            data: null,
          },
        };
      }
      return {data: {success: true}};
    }) as typeof api.post);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    resetSetupPrecheckForTests();
  });

  it('redirects first visit on / to /setup, completes 4-step wizard, and refuses later /setup visits', async () => {
    const router = createMemoryRouter(buildRoutes(), {
      initialEntries: ['/'],
    });
    render(<RouterProvider router={router} />);

    // 1. Global pre-check redirects uninitialized '/' to '/setup' (Step 0: Database check)
    expect(
      await screen.findByRole('heading', {name: 'System setup wizard'}),
    ).toBeInTheDocument();
    expect(await screen.findByText('PostgreSQL detected')).toBeInTheDocument();

    // Advance to Step 1: Administrator account
    fireEvent.click(screen.getByRole('button', {name: /Next/i}));

    const usernameInput = await screen.findByLabelText(
      /Administrator username/i,
    );
    const passwordInput = screen.getByLabelText(/^Password/i);
    const confirmInput = screen.getByLabelText(/Confirm password/i);

    fireEvent.change(usernameInput, {target: {value: 'rootadmin'}});
    fireEvent.change(passwordInput, {target: {value: 'StrongPass123!'}});
    fireEvent.change(confirmInput, {target: {value: 'StrongPass123!'}});

    // Advance to Step 2: Usage mode
    fireEvent.click(screen.getByRole('button', {name: /Next/i}));
    const personalUseRadio = await screen.findByRole('radio', {
      name: /Personal use/i,
    });
    fireEvent.click(personalUseRadio);

    // Advance to Step 3: Review & initialize
    fireEvent.click(screen.getByRole('button', {name: /Next/i}));
    expect(await screen.findByText('Ready to initialize')).toBeInTheDocument();
    expect(screen.getByText('rootadmin')).toBeInTheDocument();
    expect(screen.getByText('Personal use mode')).toBeInTheDocument();

    // Submit initialization -> persists and navigates to '/'
    fireEvent.click(screen.getByRole('button', {name: /Initialize system/i}));

    await waitFor(() => {
      expect(capturedPostBody).toEqual({
        username: 'rootadmin',
        password: 'StrongPass123!',
        confirmPassword: 'StrongPass123!',
        SelfUseModeEnabled: true,
        DemoSiteEnabled: false,
      });
    });

    expect(
      await screen.findByRole('heading', {name: 'openrouter', level: 1}),
    ).toBeInTheDocument();

    // 2. Later visits to '/setup' are refused and redirected back to '/'
    await router.navigate('/setup');
    expect(router.state.location.pathname).toBe('/');
  });
});
