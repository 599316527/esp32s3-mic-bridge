export class LocalizedError extends Error {}

export function isDeviceSelectionCancelled(error: unknown): boolean {
  return error instanceof DOMException && error.name === "NotFoundError" ||
    error instanceof Error && error.message === "User cancelled the requestDevice() chooser.";
}

export function localizedMessage(error: unknown, fallback: string): string {
  if (error instanceof LocalizedError) {
    if (error.cause !== undefined) console.warn(error);
    return error.message;
  }
  console.warn(error);
  return fallback;
}
