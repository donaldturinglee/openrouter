/** Setup bootstrap status returned by `GET /api/setup`. */
export interface SetupStatusData {
  status: boolean;
  root_init: boolean;
  database_type: string;
  SelfUseModeEnabled?: boolean;
  DemoSiteEnabled?: boolean;
}

/** Three usage modes presented in Step 2 of `/setup`. */
export type SetupUsageMode = 'external' | 'self' | 'demo';

/** Form values collected across the 4-step `/setup` wizard. */
export interface SetupFormValues {
  username: string;
  password: string;
  confirmPassword: string;
  usageMode: SetupUsageMode;
}

/** Request payload sent to `POST /api/setup`. */
export interface SetupSubmitPayload {
  username?: string;
  password?: string;
  confirmPassword?: string;
  SelfUseModeEnabled: boolean;
  DemoSiteEnabled: boolean;
}
