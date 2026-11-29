/** Numeric role levels aligned with new-api's user hierarchy. */
export const USER_ROLE = {
  GUEST: 0,
  COMMON: 1,
  ADMIN: 10,
  ROOT: 100,
} as const;

/** A numeric user role value. */
export type UserRole = (typeof USER_ROLE)[keyof typeof USER_ROLE];
