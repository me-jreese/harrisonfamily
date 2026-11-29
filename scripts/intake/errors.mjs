// Errors carry a fixed code string and nothing else: never a cell, name, email, place, note or key.
export class IntakeError extends Error {
  constructor(code) { super(code); this.name = "IntakeError"; this.code = code; }
}
export const codeOf = (e) => (e instanceof IntakeError ? e.code : "internal_error");
