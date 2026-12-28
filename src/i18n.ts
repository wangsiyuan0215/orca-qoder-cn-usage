const ZH: Record<string, string> = {
  'Qoder CN': 'Qoder CN',
  'Qoder CN enterprise usage': 'Qoder CN 企业用量',
  'Qoder CN: {0}% ({1}% Left)': 'Qoder CN：{0}%（剩余 {1}%）',
  'Qoder CN: {0}': 'Qoder CN：{0}',
  'Refreshing…': '刷新中…',
  'Click to authorize': '点击授权',
  'Loading...': '加载中...',
  'CLI missing': '未安装 CLI',
  'Enterprise required': '需企业版账号',
  'Waiting…': '等待授权…',
  Unavailable: '用量不可用',
  Remaining: '剩余',
  'Showing the last successful data because refresh failed.': '刷新失败，当前显示最后一次成功的数据。',
  'Qoder CN CLI (qoderclicn) is not installed.': '未安装 Qoder CN CLI（qoderclicn）。',
  'This Qoder CN CLI login is not an enterprise account.': '当前 Qoder CN CLI 登录的不是企业版账号。',
  'Qoder CN CLI is not signed in.': 'Qoder CN CLI 尚未登录。',
  'Could not read Qoder CN CLI login status.': '无法读取 Qoder CN CLI 的登录状态。',
  'Finish browser login in Qoder CN CLI.': '请在浏览器中完成 Qoder CN CLI 登录。',
  'Enterprise login did not finish.': '企业登录未完成。',
  'Enterprise login failed.': '企业登录失败。',
  'Enterprise login timed out.': '企业登录超时。',
  'CLI is already signed in to another account. Run qoderclicn logout in a terminal first.':
    'CLI 已登录其他账号。请先在终端执行 qoderclicn logout，再重新授权。',
  'Usage refresh failed.': '用量刷新失败。',
  'Usage request timed out.': '用量请求超时。',
  'Qoder CLI returned no enterprise quota figures.': 'Qoder CLI 未返回企业额度数据。',
  'Qoder CN CLI login is missing or expired.': 'Qoder CN CLI 登录已失效，请重新授权。',
  'Could not start Qoder CN CLI.': '无法启动 Qoder CN CLI。',
  'Qoder CN CLI exited before returning usage.': 'Qoder CN CLI 在返回用量前退出了。',
  'Qoder CN CLI exited before returning usage (check CLI login).': 'Qoder CN CLI 在返回用量前退出了（请检查 CLI 登录状态）。',
  'Unsupported Qoder CLI protocol.': '当前 Qoder CLI 协议版本不受支持。',
  'Qoder CN Usage needs enterprise login': 'Qoder CN 用量需要登录企业账号',
  'Open Command Palette and run "Qoder CN Usage: Authorize enterprise login".':
    '打开命令面板（Cmd/Ctrl+Shift+P），运行 “Qoder CN Usage: Authorize enterprise login” 完成授权登录。'
}

export function isZh(locale: string): boolean {
  return locale.toLowerCase().startsWith('zh')
}

export function t(locale: string, key: string, ...values: Array<string | number>): string {
  const source = isZh(locale) ? ZH[key] || key : key
  return values.reduce<string>((text, value, index) => text.replace(`{${index}}`, String(value)), source)
}

export function translate(locale: string, message: string | null | undefined): string {
  if (!message) return ''
  if (!isZh(locale)) return message
  if (ZH[message]) return ZH[message]
  if (message.startsWith('Usage request failed: ')) {
    return `用量请求失败：${message.slice('Usage request failed: '.length)}`
  }
  return message
}

export function statusUsageText(locale: string, used: string, left: string): string {
  return t(locale, 'Qoder CN: {0}% ({1}% Left)', used, left)
}

export function statusLabel(locale: string, state: string): string {
  return t(locale, 'Qoder CN: {0}', t(locale, state))
}
