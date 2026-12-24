const ZH: Record<string, string> = {
  'Qoder CN': 'Qoder CN',
  'Qoder CN Usage': 'Qoder CN 用量',
  'Qoder CN Enterprise Usage': 'Qoder CN 企业用量',
  'Qoder CN enterprise usage': 'Qoder CN 企业用量',
  'Qoder CN: {0}% ({1}% Left)': 'Qoder CN：{0}%（剩余 {1}%）',
  'Qoder CN: {0}': 'Qoder CN：{0}',
  Refresh: '刷新',
  'Refreshing…': '刷新中…',
  'View usage details': '查看用量明细',
  'Authorize enterprise login': '授权登录',
  'Waiting for browser login…': '等待浏览器授权…',
  Authorize: '需要授权',
  'Click to authorize': '点击授权',
  'Loading...': '加载中...',
  'CLI missing': '未安装 CLI',
  'Enterprise required': '需企业版账号',
  'Waiting…': '等待授权…',
  Unavailable: '用量不可用',
  Enterprise: '当前企业',
  Account: '账号',
  Plan: '方案',
  Cancel: '取消',
  'Org shared credits': '企业共享资源包',
  'Plan credits': '套餐额度',
  'Add-on credits': '加购资源包',
  'Credits used': '额度使用比例',
  Remaining: '剩余',
  'Credit packs': '资源包',
  Usage: '用量',
  Used: '已用',
  'Valid until': '有效期至',
  'Last successful update': '最后成功更新',
  'Not updated yet': '尚未更新',
  'Loading current usage…': '正在加载当前用量…',
  'Usage is unavailable.': '暂时无法获取用量。',
  'Showing the last successful data because refresh failed.': '刷新失败，当前显示最后一次成功的数据。',
  'Credits figures come from Qoder CN and may be delayed.': 'Credits 数据来自 Qoder CN，可能存在延迟。',
  'Credits quota exhausted. Contact your organization admin or purchase more.':
    '额度已用尽，请联系企业管理员或购买更多资源包。',
  'Install Qoder CN CLI to see enterprise credits here.': '安装 Qoder CN CLI 后即可在此查看企业 Credits 用量。',
  'Open CLI docs': '查看 CLI 安装文档',
  'Open sign-in page': '打开登录页',
  'Signing in here updates the default Qoder CN CLI login on this machine.':
    '在此登录会更新本机 Qoder CN CLI 的默认登录账号。',
  'Switching from a non-enterprise account requires signing out of Qoder CN CLI in a terminal first.':
    '切换到企业账号前，请先在终端退出当前 Qoder CN CLI 登录（qoderclicn logout）。',
  'If no browser window appeared, click "Open sign-in page" below.':
    '如果浏览器没有自动打开，请点击下方“打开登录页”。',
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
  'Qoder CLI returned no enterprise quota figures.': 'Qoder CLI 未返回企业额度数据。',
  'Qoder CN CLI login is missing or expired.': 'Qoder CN CLI 登录已失效，请重新授权。',
  'Could not start Qoder CN CLI.': '无法启动 Qoder CN CLI。',
  'Qoder CN CLI exited before returning usage.': 'Qoder CN CLI 在返回用量前退出了。',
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
