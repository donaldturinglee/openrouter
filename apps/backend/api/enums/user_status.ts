/** Numeric account status codes aligned with new-api. */
export const USER_STATUS = {
  ENABLED: 1,
  DISABLED: 2,
} as const;

/** A numeric user status value. */
export type UserStatus = (typeof USER_STATUS)[keyof typeof USER_STATUS];
