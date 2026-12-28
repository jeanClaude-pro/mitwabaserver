/** Every code here has a matching translation in the client (errors.<CODE>). */
export const ERROR_STATUS = {
  VALIDATION_ERROR: 400,
  UNAUTHENTICATED: 401,
  INVALID_CREDENTIALS: 401,
  SESSION_EXPIRED: 401,
  SESSION_IDLE: 401,
  SESSION_REPLACED: 401,
  TOKEN_REUSED: 401,
  FORBIDDEN: 403,
  ACCOUNT_PENDING: 403,
  SIGNUP_DISABLED: 403,
  PASSWORD_CHANGE_REQUIRED: 403,
  ORIGIN_REJECTED: 403,
  NOT_FOUND: 404,
  DUPLICATE_VALUE: 409,
  INSUFFICIENT_STOCK: 409,
  PRODUCT_ARCHIVED: 409,
  PRODUCT_HAS_STOCK: 409,
  IDEMPOTENCY_KEY_REUSED: 409,
  ALREADY_REVERSED: 409,
  NOT_REVERSIBLE: 409,
  ALREADY_PROCESSED: 409,
  INVALID_STATUS: 409,
  COUNT_AMBIGUOUS: 409,
  RECOUNT_REVIEW_REQUIRED: 409,
  LAST_SUPERADMIN: 409,
  FIELD_LOCKED: 409,
  IN_USE: 409,
  BALANCE_ALREADY_CONSISTENT: 409,
  STOCK_CHANGED: 409,
  FINANCE_DISABLED: 409,
  TOO_MANY_ROWS: 413,
  PAYLOAD_TOO_LARGE: 413,
  UNSUPPORTED_FILE: 415,
  ACCOUNT_LOCKED: 429,
  RATE_LIMITED: 429,
  INTERNAL_ERROR: 500,
  SERVICE_UNAVAILABLE: 503,
} as const;

export type ErrorCode = keyof typeof ERROR_STATUS;

export class AppError extends Error {
  readonly status: number;
  constructor(
    readonly code: ErrorCode,
    message?: string,
    readonly details?: unknown,
  ) {
    super(message ?? code);
    this.status = ERROR_STATUS[code];
  }
}

export const notFound = (resource: string) => new AppError('NOT_FOUND', `${resource} not found`, { resource });

export function duplicateKey(err: unknown): Record<string, unknown> | null {
  if (typeof err === 'object' && err !== null && 'code' in err && err.code === 11000) {
    return 'keyValue' in err && typeof err.keyValue === 'object' && err.keyValue ? { ...err.keyValue } : {};
  }
  return null;
}
