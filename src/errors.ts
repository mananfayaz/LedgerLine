// One error type for every "expected" failure (bad input, not found,
// not enough money...). Each carries the HTTP status to send back and a
// short machine-readable code that client apps can check, e.g. "insufficient_funds".

export class AppError extends Error {
  constructor(
    public readonly status: number,
    public readonly code: string,
    message: string,
    public readonly details?: unknown,
  ) {
    super(message);
  }
}

export const notFound = (what: string, id: string) =>
  new AppError(404, "not_found", `${what} ${id} was not found`);
