const SENSITIVE_HEADER_RE =
  /(auth|token|secret|api[-_]?key|cookie|password|passwd|credential|bearer|session|key)/i;

export function isSensitiveHeaderName(headerName: string): boolean {
  return SENSITIVE_HEADER_RE.test(headerName.trim());
}
