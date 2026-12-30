const AUTH_BEARER_PATTERN = /\b(Authorization\s*:\s*Bearer\s+)(?!\[REDACTED\])[^\s"',;}\]]+/gi;
const URL_CREDENTIALS_PATTERN = /([a-zA-Z][a-zA-Z0-9+.-]*:\/\/)(?!\[REDACTED\]@)([^/\s@"'<>]+)@/g;
const JSON_SECRET_PATTERN = /("(?:secret|token)"\s*:\s*")((?:\\.|[^"\\])*)(")/gi;
const QUERY_SECRET_PATTERN = /((?:[?&]|\b)(?:secret|token)\s*[:=]\s*)(?!\[REDACTED\])[^&\s"'<>}\]]+/gi;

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

export function extractInlineSecrets(value: unknown, out: string[] = []): string[] {
  if (Array.isArray(value)) {
    for (const item of value) {
      extractInlineSecrets(item, out);
    }
    return out;
  }
  if (value !== null && typeof value === "object") {
    for (const [key, entry] of Object.entries(value)) {
      if ((key === "secret" || key === "token") && typeof entry === "string" && entry.length > 0) {
        out.push(entry);
      } else {
        extractInlineSecrets(entry, out);
      }
    }
  }
  return out;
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

export function redactDiagnosticText(text: string, secrets: readonly string[]): string {
  let result = redactText(text, secrets);
  result = result.replace(JSON_SECRET_PATTERN, "$1[REDACTED]$3");
  result = result.replace(QUERY_SECRET_PATTERN, "$1[REDACTED]");
  return result;
}

export function redactDiagnosticUnknown(value: unknown, secrets: readonly string[]): unknown {
  if (typeof value === "string") {
    return redactDiagnosticText(value, secrets);
  }
  if (Array.isArray(value)) {
    return value.map((item) => redactDiagnosticUnknown(item, secrets));
  }
  if (value !== null && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(value)) {
      if ((key === "secret" || key === "token") && typeof entry === "string") {
        out[key] = "[REDACTED]";
      } else {
        out[key] = redactDiagnosticUnknown(entry, secrets);
      }
    }
    return out;
  }
  return value;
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
