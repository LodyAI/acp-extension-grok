/**
 * Shared JSON-RPC, ACP envelope, and `_meta.lody` primitives.
 *
 * @typedef {string | number} JsonRpcId
 * @typedef {{
 *   toRuntime: Array<Record<string, unknown>>,
 *   toClient: Array<Record<string, unknown>>,
 *   deferredSessionResponseIds?: JsonRpcId[],
 *   settledSessionResponseIds?: JsonRpcId[],
 * }} ProxyOutput
 */

export function logicalExtensionMethod(method) {
  return typeof method === 'string' && method.startsWith('_') ? method.slice(1) : method;
}

export function wireExtensionMethod(method) {
  return `_${method}`;
}

export function optionalNonnegativeNumber(value) {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : undefined;
}

export function nonnegativeNumberOrZero(value) {
  return optionalNonnegativeNumber(value) ?? 0;
}

export function isoToEpochSeconds(value) {
  if (typeof value !== 'string') return undefined;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? Math.floor(ms / 1_000) : undefined;
}

export function trimmedString(value) {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined;
}

export function errorResponse(id, message, code = -32602) {
  return { jsonrpc: '2.0', id, error: { code, message } };
}

export function stripLodyMetaKey(meta, key) {
  if (!meta || typeof meta !== 'object') return meta;
  const lody = meta.lody;
  if (!lody || typeof lody !== 'object' || !Object.hasOwn(lody, key)) return meta;
  const { [key]: _removed, ...remainingLody } = lody;
  const { lody: _lody, ...remainingMeta } = meta;
  return Object.keys(remainingLody).length > 0
    ? { ...remainingMeta, lody: remainingLody }
    : remainingMeta;
}

export function mergeLodyMeta(meta, patch) {
  const base = meta && typeof meta === 'object' ? meta : {};
  const existingLody = base.lody && typeof base.lody === 'object' ? base.lody : {};
  return {
    ...base,
    lody: {
      ...existingLody,
      ...patch,
    },
  };
}

export function unwrapGatewayRequest(message, expectedMethod) {
  const wrapped = message.params?.method === expectedMethod;
  return { wrapped, params: wrapped ? message.params.params : message.params };
}

export function wrapGatewayResult(wrapped, payload) {
  return wrapped ? { result: payload } : payload;
}

export function unwrapExtensionResult(result) {
  if (!result || typeof result !== 'object') return result;
  return Object.prototype.hasOwnProperty.call(result, 'result') ? result.result : result;
}

export function textContentBlock(text) {
  return { type: 'content', content: { type: 'text', text } };
}

export function sessionUpdate(sessionId, update, paramsMeta) {
  return {
    jsonrpc: '2.0',
    method: 'session/update',
    params: {
      sessionId,
      ...(paramsMeta === undefined ? {} : { _meta: paramsMeta }),
      update,
    },
  };
}

export function configOptionUpdate(sessionId, configOptions) {
  return sessionUpdate(sessionId, {
    sessionUpdate: 'config_option_update',
    configOptions,
  });
}
