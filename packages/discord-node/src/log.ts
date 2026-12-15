/**
 * The only error facts the adapter logs: what was being done, the error's class name, and Discord's error code and
 * HTTP status when there are any. Never an error message: database errors embed SQL and its parameters (report
 * reasons, notes), and Discord errors carry request bodies, interaction webhook URLs and tokens.
 */
export interface SafeError {
  /** A fixed label for the operation, such as "/ban effect banMember" or "messageCreate handler". */
  readonly operation: string;
  readonly name: string;
  /** Discord's JSON error code (for example 50007, cannot DM this user), when the error came from Discord. */
  readonly code?: number | string;
  /** HTTP status, when the error came from an HTTP call. */
  readonly status?: number;
}

/** Receives sanitized errors only. The app may send them anywhere: they hold no member text. */
export type ErrorLogger = (error: SafeError) => void;

const NAME = /^[A-Za-z][A-Za-z0-9_]{0,63}$/;

/** Reduces any thrown value to SafeError. */
export function safeError(operation: string, error: unknown): SafeError {
  const record = typeof error === 'object' && error !== null ? (error as Record<string, unknown>) : {};
  const rawName = error instanceof Error ? error.name : typeof record['name'] === 'string' ? record['name'] : 'UnknownError';
  const name = NAME.test(rawName) ? rawName : 'Error';
  const code = record['code'];
  const status = record['status'];
  return {
    operation,
    name,
    ...(typeof code === 'number' || (typeof code === 'string' && /^[A-Z0-9_]{1,40}$/.test(code)) ? { code } : {}),
    ...(typeof status === 'number' ? { status } : {}),
  };
}

/** One line for a console: "operation failed: Name code 50007 status 403". */
export function formatSafeError(e: SafeError): string {
  return `${e.operation} failed: ${e.name}${e.code !== undefined ? ` code ${e.code}` : ''}${e.status !== undefined ? ` status ${e.status}` : ''}`;
}

export const consoleErrorLogger: ErrorLogger = (e) => console.error(formatSafeError(e));
