/**
 * Every diagnostic the tool emits is a DispatchError with a stable machine
 * readable `code`.  The CLI and the HTTP endpoint both surface `toJSON()` so
 * that a supervisor can trace a blocked decision back to its inputs.
 */
export class DispatchError extends Error {
  constructor(code, message, details = {}) {
    super(message, details.cause ? { cause: details.cause } : undefined);
    this.name = 'DispatchError';
    this.code = code;
    this.details = details;
  }

  toJSON() {
    return { code: this.code, message: this.message, ...this.details };
  }
}
