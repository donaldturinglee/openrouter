/** Match the account email format and the users.email column limit. */
export function isValidAccountEmail(raw: string): boolean {
  const email = raw.trim();
  return (
    email.length <= 50 &&
    !email.includes('\0') &&
    /^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+$/.test(email)
  );
}

/** Pass the email between auth forms without putting it in the URL. */
export function readCarriedEmail(state: unknown): string {
  return state &&
    typeof state === 'object' &&
    'email' in state &&
    typeof state.email === 'string'
    ? state.email.trim()
    : '';
}
