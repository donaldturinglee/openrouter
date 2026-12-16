/** Match the account email format and the accounts.email column limit. */
export function isValidAccountEmail(raw: string): boolean {
  const email = raw.trim();
  return (
    email.length <= 50 &&
    !email.includes('\0') &&
    /^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+$/.test(email)
  );
}
