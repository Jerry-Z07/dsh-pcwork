// 后端只有 Windows 实现。平台判定集中在这里：日志、面板 API 与文档用同一个结论，
// 不在各处重复写平台字符串。
export const SUPPORTED_PLATFORM = 'win32'

/** 平台的可读名：给用户看的文案不直接摊出 darwin / linux。 */
export function platformName(platform = process.platform) {
  if (platform === 'win32') return 'Windows'
  if (platform === 'darwin') return 'macOS'
  return platform
}

/** 当前平台有没有可用的后端。 */
export function isSupportedPlatform(platform = process.platform) {
  return platform === SUPPORTED_PLATFORM
}

/** 不支持时的说明。 */
export function platformUnsupportedMessage(platform = process.platform) {
  return `PCWork 只支持 Windows。当前系统：${platformName(platform)}。桌面工具、预览与输入都不可用。`
}