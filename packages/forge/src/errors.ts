export class AbortError extends Error {
  override readonly name = "AbortError";
  constructor(message = "The operation was aborted") {
    super(message);
  }
}
export class ForgeNotFoundError extends Error {
  override readonly name = "ForgeNotFoundError";
}
export class ForgeVersionError extends Error {
  override readonly name = "ForgeVersionError";
}
export class ForgeProcessError extends Error {
  override readonly name = "ForgeProcessError";
  constructor(message: string, readonly exitCode: number | null, readonly stderrTail: string) {
    super(message);
  }
}
export class ForgeProtocolError extends Error {
  override readonly name = "ForgeProtocolError";
  constructor(message: string, readonly code?: number, readonly data?: unknown) {
    super(message);
  }
}
