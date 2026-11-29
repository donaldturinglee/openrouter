/** Returns the UTF-8 byte length of `value` (`new-api` enforces `<= 12` bytes on setup username). */
export function getUtf8ByteLength(value: string): number {
  return new TextEncoder().encode(value).byteLength;
}

/** Evaluates password policy (`8..128` Unicode code points, no trimming) and strength score (`0..4`). */
export function evaluatePasswordStrength(password: string): {
  codePointLength: number;
  meetsLengthPolicy: boolean;
  score: 0 | 1 | 2 | 3 | 4;
  labelKey: string;
} {
  const codePointLength = Array.from(password).length;
  if (codePointLength === 0) {
    return {
      codePointLength: 0,
      meetsLengthPolicy: false,
      score: 0,
      labelKey: 'Password strength empty',
    };
  }

  const meetsLengthPolicy = codePointLength >= 8 && codePointLength <= 128;
  let points = 0;
  if (meetsLengthPolicy) {
    points += 1;
  }
  if (codePointLength >= 15) {
    points += 1;
  }
  if (/[a-z]/.test(password) && /[A-Z]/.test(password)) {
    points += 1;
  }
  if (/\d/.test(password) && /[^a-zA-Z0-9]/.test(password)) {
    points += 1;
  }

  const clampedScore = (
    !meetsLengthPolicy ? 1 : Math.min(4, Math.max(1, points))
  ) as 1 | 2 | 3 | 4;

  const labelByScore: Record<1 | 2 | 3 | 4, string> = {
    1: 'Password strength weak',
    2: 'Password strength fair',
    3: 'Password strength good',
    4: 'Password strength strong',
  };

  return {
    codePointLength,
    meetsLengthPolicy,
    score: clampedScore,
    labelKey: labelByScore[clampedScore],
  };
}
