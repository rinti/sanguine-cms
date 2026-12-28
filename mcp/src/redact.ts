const AUTH_BEARER_PATTERN = /\b(Authorization\s*:\s*Bearer\s+)(?!\[REDACTED\])[^\s"',;}\]]+/gi;
const URL_CREDENTIALS_PATTERN = /([a-zA-Z][a-zA-Z0-9+.-]*:\/\/)(?!\[REDACTED\]@)([^/\s@"'<>]+)@/g;

function escapeRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function collectReplacements(secrets: readonly string[]): string[] {
  const unique = new Set<string>();
  for (const secret of secrets) {
    if (secret.length === 0) {
      continue;
    }
    unique.add(secret);
    const encoded = encodeURIComponent(secret);
    if (encoded !== secret && encoded.length > 0) {
      unique.add(encoded);
    }
  }
  return Array.from(unique).sort((a, b) => b.length - a.length);
}

export function redactText(text: string, secrets: readonly string[]): string {
  let result = text.replace(AUTH_BEARER_PATTERN, "$1[REDACTED]");
  result = result.replace(URL_CREDENTIALS_PATTERN, "$1[REDACTED]@");
  const replacements = collectReplacements(secrets);
  for (const secret of replacements) {
    result = result.replace(new RegExp(escapeRegex(secret), "g"), "[REDACTED]");
  }
  return result;
}

export function redactUnknown(value: unknown, secrets: readonly string[]): unknown {
  if (typeof value === "string") {
    return redactText(value, secrets);
  }
  if (Array.isArray(value)) {
    return value.map((item) => redactUnknown(item, secrets));
  }
  if (value !== null && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(value)) {
      out[key] = redactUnknown(entry, secrets);
    }
    return out;
  }
  return value;
}
