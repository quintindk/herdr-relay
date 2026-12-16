const connectionCodes = new Set(['ECONNREFUSED', 'ENOTFOUND', 'ECONNRESET', 'UND_ERR_CONNECT_TIMEOUT', 'EAI_AGAIN']);
const beforeConnect = new Set(['ECONNREFUSED', 'ENOTFOUND', 'UND_ERR_CONNECT_TIMEOUT', 'EAI_AGAIN']);

const unauthorized = error => error.status === 401 || error._tag === 'UnauthorizedError' ||
  error.name === 'UnauthorizedError' || /^(?:(?:HTTP )?401(?: Unauthorized)?|Unauthorized)$/i.test(error.message ?? '');

export function opencodeConnectionError(error, { beforeDelivery = false } = {}) {
  // SDK ClientError wraps both UnexpectedStatus and fetch's nested network error.
  for (let depth = 0; error && depth < 6; depth++, error = error.cause) {
    if (unauthorized(error) || (beforeDelivery ? beforeConnect : connectionCodes).has(error.code) ||
      !beforeDelivery && error.message === 'fetch failed') return true;
  }
  return false;
}
