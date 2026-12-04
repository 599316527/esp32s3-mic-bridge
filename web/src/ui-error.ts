export class LocalizedError extends Error {}

export function localizedMessage(error: unknown, fallback: string): string {
  if (error instanceof LocalizedError) {
    if (error.cause !== undefined) console.warn(error);
    return error.message;
  }
  console.warn(error);
  return fallback;
}
