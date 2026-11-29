/** What went wrong, in words a person can act on. */
export class SealError extends Error {
  /** A short code for programs: "words", "passphrase", "identity", "damaged", "locked", … */
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.name = "SealError";
    this.code = code;
  }
}
