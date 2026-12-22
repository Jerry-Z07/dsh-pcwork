// 浏览器扩展通道的统一错误与轻量参数校验；适配器把各家错误码折到这里。

export class BrowserExtError extends Error {
  constructor(code, message, extra = {}) {
    super(message)
    this.name = 'BrowserExtError'
    this.code = code
    this.extra = extra
  }
}

/** 从扩展的 error 字段构造统一错误，保留原始 code 以便模型判断重试方式。 */
export function extensionFailure(error, fallbackCode = 'extension_error') {
  if (error instanceof BrowserExtError) return error
  if (error && typeof error === 'object') {
    return new BrowserExtError(
      typeof error.code === 'string' && error.code ? error.code : fallbackCode,
      typeof error.message === 'string' && error.message ? error.message : JSON.stringify(error),
      { retryable: error.retryable === true, outcome: error.outcome },
    )
  }
  return new BrowserExtError(fallbackCode, String(error))
}

/** 要求非空字符串；工具参数在这里就拒绝，别把空值送进扩展。 */
export function nonEmptyString(value, name) {
  if (typeof value !== 'string' || value.length === 0) throw new BrowserExtError('invalid_params', `${name} 必须是非空字符串`)
  return value
}

/** 把 tabId 规范成 number；扩展协议里的 tab id 都是数字。 */
export function numericTabId(value, name = 'tabId') {
  const number = typeof value === 'string' && /^\d+$/.test(value) ? Number(value) : value
  if (typeof number !== 'number' || !Number.isSafeInteger(number) || number < 0) {
    throw new BrowserExtError('invalid_params', `${name} 必须是标签页编号`)
  }
  return number
}
