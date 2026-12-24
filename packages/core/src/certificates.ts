import { certificateFailure } from '@cortexkit/common-auth/certificates'

/**
 * A request the plugin sent itself failed on the server's HTTPS certificate.
 * The message is common-auth's finished text for the person. The original error
 * is left out on purpose, because its text can hold the server's address.
 */
export class CertificateRefusal extends Error {
  readonly code = 'certificate'
  constructor(message: string) {
    super(message)
    this.name = 'CertificateRefusal'
  }
}

/**
 * The refusal for a failed send, or undefined when the certificate wasn't the
 * cause. Pass the error as the transport threw it: Node puts the certificate
 * code on the error's `cause`, which the credential redactor drops.
 */
export function certificateRefusal(
  error: unknown,
  program: 'OpenCode' | 'Pi',
): CertificateRefusal | undefined {
  const failure = certificateFailure(error, program)
  return failure && new CertificateRefusal(failure.message)
}

/**
 * Recognised by name: the credential redactor copies errors into plain ones,
 * and another bundled copy of the class would fail `instanceof`.
 */
export function isCertificateRefusal(error: unknown): error is Error {
  return error instanceof Error && error.name === 'CertificateRefusal'
}

/** Whether OpenCode's error text shows a refusal made by `certificateRefusal`. */
export function isCertificateText(text: string): boolean {
  // The text ends with the certificate code in brackets, and the code alone
  // gives the whole text again to compare with.
  for (const [, code] of text.matchAll(/\(([A-Z_]+)\)/gu)) {
    const failure = certificateFailure({ code }, 'OpenCode')
    if (failure && text.includes(failure.message)) return true
  }
  return false
}
