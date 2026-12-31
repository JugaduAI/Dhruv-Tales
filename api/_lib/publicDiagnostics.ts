// Keep user-facing validation text while withholding provider diagnostics.
export function containsDiagnostic(message: string): boolean {
  return /(?:https?:\/\/|\b(?:authorization|bearer|service_role|api[_-]?key|access_token|refresh_token|signature|secret|sqlstate|postgrest|postgresql|stack trace)\b|\bPGRST\d+|\b(?:relation|column|constraint|function)\s+["']|\b(?:duplicate key|invalid input syntax|violates .*constraint)|^\s*[{[]|\n\s*at\s+|\beyJ[\w-]+\.[\w-]+\.)/i.test(message);
}
