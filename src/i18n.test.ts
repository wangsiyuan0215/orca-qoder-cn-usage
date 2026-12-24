import { assert, test } from 'orca/testing'
import { statusLabel, statusUsageText, t, translate } from './i18n'
import { detectLocale } from './locale'

test('status bar keeps a localized Qoder CN label within 64 characters', () => {
  assert.equal(statusUsageText('en-US', '12.34', '87.66'), 'Qoder CN: 12.34% (87.66% Left)')
  assert.equal(statusUsageText('zh-CN', '1.13', '98.87'), 'Qoder CN：1.13%（剩余 98.87%）')
  assert.ok(statusUsageText('en-US', '100.00', '0.00').length <= 64)
  assert.ok(statusUsageText('zh-CN', '100.00', '0.00').length <= 64)
  assert.equal(statusLabel('zh-CN', 'Authorize'), 'Qoder CN：需要授权')
  assert.equal(statusLabel('zh-CN', 'Click to authorize'), 'Qoder CN：点击授权')
  assert.equal(statusLabel('en-US', 'Click to authorize'), 'Qoder CN: Click to authorize')
  assert.equal(t('zh-CN', 'Loading...'), '加载中...')
  assert.ok(statusLabel('zh-CN', 'Enterprise required').length <= 64)
})

test('translates panel strings and error reasons for zh locales', () => {
  assert.equal(t('zh-CN', 'Refresh'), '刷新')
  assert.equal(t('zh-CN', 'Org shared credits'), '企业共享资源包')
  assert.equal(t('en-US', 'Refresh'), 'Refresh')
  assert.equal(translate('zh-CN', 'Qoder CN CLI is not signed in.'), 'Qoder CN CLI 尚未登录。')
  assert.match(translate('zh-CN', 'Usage request failed: timeout'), /^用量请求失败：/)
})

test('covers fallback translations, empty inputs and zh case handling', () => {
  assert.equal(t('ZH-cn', 'Unknown key {0}'), 'Unknown key {0}')
  assert.equal(t('zh-CN', 'Missing {0} and {1}', 'A', 2), 'Missing A and 2')
  assert.equal(t('en-US', 'Unknown {0}', 'X'), 'Unknown X')
  assert.equal(translate('zh-CN', ''), '')
  assert.equal(translate('zh-CN', null), '')
  assert.equal(translate('zh-CN', undefined), '')
  assert.equal(translate('en-US', 'Qoder CN CLI is not signed in.'), 'Qoder CN CLI is not signed in.')
  assert.equal(translate('zh-CN', 'Untranslated detail message'), 'Untranslated detail message')
  assert.equal(translate('en-US', 'Usage request failed: timeout'), 'Usage request failed: timeout')
})

test('explicit locale wins over fallback detection', () => {
  assert.equal(detectLocale('en-US'), 'en-US')
  assert.equal(detectLocale('zh-Hans-CN'), 'zh-Hans-CN')
})
