import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import cp from 'node:child_process'
import os from 'node:os'
import { assert, test } from 'orca/testing'
import { detectLocale } from './locale'
import { patchBuiltin, setPlatform, withEnv } from './test-kit'

const root = mkdtempSync(join(tmpdir(), 'qoder-locale-test-'))
process.on('exit', () => {
  try {
    rmSync(root, { recursive: true, force: true })
  } catch {
    // Best-effort temp cleanup.
  }
})

let nowMs = 1_000_000_000
const realDateNow = Date.now
process.on('exit', () => {
  Date.now = realDateNow
})

function advance(): void {
  nowMs += 10_000
  Date.now = () => nowMs
}

function createDb(dir: string, rows: Array<{ domain: string; payload: string }>, fileName = 'profile-state.db'): string {
  mkdirSync(dir, { recursive: true })
  const file = join(dir, fileName)
  const db = new DatabaseSync(file)
  try {
    db.exec('CREATE TABLE profile_state_documents (domain TEXT PRIMARY KEY, payload TEXT)')
    for (const row of rows) {
      db.prepare('INSERT INTO profile_state_documents (domain, payload) VALUES (?, ?)').run(row.domain, row.payload)
    }
  } finally {
    db.close()
  }
  return file
}

const cleanEnv = {
  ORCA_PROFILE_DB: undefined,
  ORCA_SUPPORT_DIR: undefined,
  XDG_CONFIG_HOME: undefined,
  APPDATA: undefined,
  LC_ALL: undefined,
  LC_MESSAGES: undefined,
  LANG: undefined
}

test('detectLocale returns usable explicit locale without touching cache or system', () => {
  assert.equal(detectLocale('  fr_FR  '), 'fr-FR')
  assert.equal(detectLocale('en_US.UTF-8'), 'en-US.UTF-8')
  advance()
  withEnv({ ...cleanEnv, ORCA_PROFILE_DB: join(root, 'missing.db'), LC_ALL: 'it_IT' }, () => {
    const restorePlatform = setPlatform('linux')
    try {
      assert.equal(detectLocale('C'), 'it-IT')
      advance()
      assert.equal(detectLocale('   '), 'it-IT')
      advance()
      assert.equal(detectLocale('POSIX'), 'it-IT')
      advance()
      assert.equal(detectLocale('c.UTF-8'), 'it-IT')
      advance()
      assert.equal(detectLocale(''), 'it-IT')
    } finally {
      restorePlatform()
    }
  })
})

test('systemLocale handles darwin AppleLocale success, unusable value and failure', () => {
  const cases: Array<{ out?: string; throws?: boolean; env: Record<string, string | undefined>; expected: string }> = [
    { out: 'ja_JP.UTF-8\n', env: cleanEnv, expected: 'ja-JP.UTF-8' },
    { out: 'C\n', env: { ...cleanEnv, LC_ALL: 'ko_KR' }, expected: 'ko-KR' },
    { throws: true, env: { ...cleanEnv, LC_ALL: '', LC_MESSAGES: 'pt_BR' }, expected: 'pt-BR' }
  ]
  for (const c of cases) {
    advance()
    withEnv({ ...cleanEnv, ...c.env, ORCA_PROFILE_DB: join(root, 'no-such-db.db') }, () => {
      const restorePlatform = setPlatform('darwin')
      const restoreExec = patchBuiltin(cp, 'execFileSync', (() => {
        if (c.throws) throw new Error('defaults missing')
        return c.out ?? ''
      }) as unknown as typeof cp.execFileSync)
      try {
        assert.equal(detectLocale(null), c.expected)
      } finally {
        restoreExec()
        restorePlatform()
      }
    })
  }
})

test('systemLocale handles non-darwin LC_ALL, LC_MESSAGES, LANG fallback chain', () => {
  advance()
  withEnv({ ...cleanEnv, ORCA_PROFILE_DB: join(root, 'no-such-db.db'), LC_ALL: 'C.UTF-8', LC_MESSAGES: 'POSIX', LANG: 'nl_NL' }, () => {
    const restorePlatform = setPlatform('linux')
    try {
      assert.equal(detectLocale(), 'nl-NL')
    } finally {
      restorePlatform()
    }
  })
  advance()
  withEnv({ ...cleanEnv, ORCA_PROFILE_DB: join(root, 'no-such-db.db'), LC_ALL: undefined, LC_MESSAGES: undefined, LANG: 'C' }, () => {
    const restorePlatform = setPlatform('linux')
    try {
      assert.equal(detectLocale(), 'en')
    } finally {
      restorePlatform()
    }
  })
})

test('profileDbPath resolves ORCA_PROFILE_DB and ORCA_SUPPORT_DIR and missing files', () => {
  const explicitDb = createDb(join(root, 'explicit-db-dir'), [{ domain: 'settings', payload: '{"uiLanguage":"sv_SE"}' }])
  advance()
  withEnv({ ...cleanEnv, ORCA_PROFILE_DB: explicitDb, LC_ALL: 'en_US' }, () => {
    assert.equal(detectLocale(), 'sv_SE')
  })

  const supportDir = join(root, 'custom-support')
  createDb(join(supportDir, 'profiles', 'local-default'), [{ domain: 'settings', payload: '{"uiLanguage":"fi-FI"}' }])
  advance()
  withEnv({ ...cleanEnv, ORCA_SUPPORT_DIR: supportDir, LC_ALL: 'de_DE' }, () => {
    assert.equal(detectLocale(), 'fi-FI')
  })

  const emptySupport = join(root, 'empty-support')
  mkdirSync(emptySupport, { recursive: true })
  advance()
  withEnv({ ...cleanEnv, ORCA_SUPPORT_DIR: emptySupport, LC_ALL: 'es_ES' }, () => {
    const restorePlatform = setPlatform('linux')
    try {
      assert.equal(detectLocale(), 'es-ES')
    } finally {
      restorePlatform()
    }
  })
})

test('profileDbPath resolves platform defaults for darwin, win32 and linux including env fallbacks', () => {
  const fakeHome = join(root, 'fake-home')
  const restoreHome = patchBuiltin(os, 'homedir', () => fakeHome)
  try {
    // darwin default
    createDb(join(fakeHome, 'Library/Application Support/orca', 'profiles', 'local-default'), [
      { domain: 'settings', payload: '{"uiLanguage":"da-DK"}' }
    ])
    advance()
    withEnv({ ...cleanEnv }, () => {
      const restorePlatform = setPlatform('darwin')
      try {
        assert.equal(detectLocale(), 'da-DK')
      } finally {
        restorePlatform()
      }
    })

    // win32 with APPDATA
    const appdata = join(root, 'win-appdata')
    createDb(join(appdata, 'orca', 'profiles', 'local-default'), [{ domain: 'settings', payload: '{"uiLanguage":"nb-NO"}' }])
    advance()
    withEnv({ ...cleanEnv, APPDATA: appdata }, () => {
      const restorePlatform = setPlatform('win32')
      try {
        assert.equal(detectLocale(), 'nb-NO')
      } finally {
        restorePlatform()
      }
    })

    // win32 without APPDATA -> homedir/AppData/Roaming (missing db -> falls back to systemLocale)
    advance()
    withEnv({ ...cleanEnv, APPDATA: undefined, LC_ALL: 'pl_PL' }, () => {
      const restorePlatform = setPlatform('win32')
      try {
        assert.equal(detectLocale(), 'pl-PL')
      } finally {
        restorePlatform()
      }
    })
    createDb(join(fakeHome, 'AppData', 'Roaming', 'orca', 'profiles', 'local-default'), [
      { domain: 'settings', payload: '{"uiLanguage":"cs-CZ"}' }
    ])
    advance()
    withEnv({ ...cleanEnv, APPDATA: undefined }, () => {
      const restorePlatform = setPlatform('win32')
      try {
        assert.equal(detectLocale(), 'cs-CZ')
      } finally {
        restorePlatform()
      }
    })

    // linux with XDG_CONFIG_HOME and without
    const xdg = join(root, 'xdg-conf')
    createDb(join(xdg, 'orca', 'profiles', 'local-default'), [{ domain: 'settings', payload: '{"uiLanguage":"tr-TR"}' }])
    advance()
    withEnv({ ...cleanEnv, XDG_CONFIG_HOME: xdg }, () => {
      const restorePlatform = setPlatform('linux')
      try {
        assert.equal(detectLocale(), 'tr-TR')
      } finally {
        restorePlatform()
      }
    })
    createDb(join(fakeHome, '.config', 'orca', 'profiles', 'local-default'), [
      { domain: 'settings', payload: '{"uiLanguage":"uk-UA"}' }
    ])
    advance()
    withEnv({ ...cleanEnv, XDG_CONFIG_HOME: undefined }, () => {
      const restorePlatform = setPlatform('linux')
      try {
        assert.equal(detectLocale(), 'uk-UA')
      } finally {
        restorePlatform()
      }
    })
  } finally {
    restoreHome()
  }
})

test('orcaUiLanguage handles sqlite open errors, missing/empty rows, bad payloads and non-string uiLanguage', () => {
  const goodDb = createDb(join(root, 'good-db'), [{ domain: 'settings', payload: '{"uiLanguage":"zh-CN"}' }])
  advance()
  withEnv({ ...cleanEnv, ORCA_PROFILE_DB: goodDb }, () => {
    assert.equal(detectLocale(), 'zh-CN')
  })

  const badDb = createDb(join(root, 'bad-json-db'), [{ domain: 'settings', payload: '{not-json' }])
  advance()
  withEnv({ ...cleanEnv, ORCA_PROFILE_DB: badDb, LC_ALL: 'en_GB' }, () => {
    const restorePlatform = setPlatform('linux')
    try {
      assert.equal(detectLocale(), 'en-GB')
    } finally {
      restorePlatform()
    }
  })

  const emptyTableDb = createDb(join(root, 'empty-table-db'), [])
  advance()
  withEnv({ ...cleanEnv, ORCA_PROFILE_DB: emptyTableDb, LC_ALL: 'en_GB' }, () => {
    const restorePlatform = setPlatform('linux')
    try {
      assert.equal(detectLocale(), 'en-GB')
    } finally {
      restorePlatform()
    }
  })

  const emptyPayloadDb = createDb(join(root, 'empty-payload-db'), [{ domain: 'settings', payload: '' }])
  advance()
  withEnv({ ...cleanEnv, ORCA_PROFILE_DB: emptyPayloadDb, LC_ALL: 'en_GB' }, () => {
    const restorePlatform = setPlatform('linux')
    try {
      assert.equal(detectLocale(), 'en-GB')
    } finally {
      restorePlatform()
    }
  })

  const numericUiDb = createDb(join(root, 'num-ui-db'), [{ domain: 'settings', payload: '{"uiLanguage":123}' }])
  advance()
  withEnv({ ...cleanEnv, ORCA_PROFILE_DB: numericUiDb, LC_ALL: 'en_GB' }, () => {
    const restorePlatform = setPlatform('linux')
    try {
      assert.equal(detectLocale(), 'en-GB')
    } finally {
      restorePlatform()
    }
  })

  const missingUiDb = createDb(join(root, 'missing-ui-db'), [{ domain: 'settings', payload: '{}' }])
  advance()
  withEnv({ ...cleanEnv, ORCA_PROFILE_DB: missingUiDb, LC_ALL: 'en_GB' }, () => {
    const restorePlatform = setPlatform('linux')
    try {
      assert.equal(detectLocale(), 'en-GB')
    } finally {
      restorePlatform()
    }
  })

  const nonSqliteFile = join(root, 'not-sqlite.db')
  writeFileSync(nonSqliteFile, 'this is not a sqlite database at all')
  advance()
  withEnv({ ...cleanEnv, ORCA_PROFILE_DB: nonSqliteFile, LC_ALL: 'en_GB' }, () => {
    const restorePlatform = setPlatform('linux')
    try {
      assert.equal(detectLocale(), 'en-GB')
    } finally {
      restorePlatform()
    }
  })
})

test('detectLocale handles system/empty uiLanguage and cache hit and cache expiry', () => {
  const systemDb = createDb(join(root, 'system-ui-db'), [{ domain: 'settings', payload: '{"uiLanguage":"system"}' }])
  advance()
  withEnv({ ...cleanEnv, ORCA_PROFILE_DB: systemDb, LC_ALL: 'he_IL' }, () => {
    const restorePlatform = setPlatform('linux')
    try {
      assert.equal(detectLocale(), 'he-IL')
      // Cache hit: change env but do not advance time past 2s; should still return cached value.
      process.env.LC_ALL = 'fr_FR'
      nowMs += 500
      assert.equal(detectLocale(), 'he-IL')
    } finally {
      restorePlatform()
    }
  })

  const emptyUiDb = createDb(join(root, 'empty-ui-db'), [{ domain: 'settings', payload: '{"uiLanguage":""}' }])
  advance()
  withEnv({ ...cleanEnv, ORCA_PROFILE_DB: emptyUiDb, LC_ALL: 'ru_RU' }, () => {
    const restorePlatform = setPlatform('linux')
    try {
      assert.equal(detectLocale(), 'ru-RU')
    } finally {
      restorePlatform()
    }
  })
})
