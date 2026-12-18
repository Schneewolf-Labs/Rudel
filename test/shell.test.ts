import { describe, expect, test } from 'bun:test'
import { hostArgv, SSH_PREFIX, shellQuote, UnsafeArgumentError } from '../server/shell'

/** Have a real POSIX sh parse `quoted` and print each resulting word NUL-terminated. */
async function shWords(quoted: string): Promise<string[]> {
  const proc = Bun.spawn(['sh', '-c', `printf '%s\\0' ${quoted}`], { stdout: 'pipe' })
  const out = await new Response(proc.stdout).text()
  await proc.exited
  return out.split('\0').slice(0, -1)
}

const HOSTILE = [
  '',
  ' ',
  'plain',
  "it's",
  "'",
  "''",
  "'\\''",
  '"double"',
  '$HOME',
  // biome-ignore lint/suspicious/noTemplateCurlyInString: a literal ${...} is the hostile input
  '${PATH}',
  '$(touch /tmp/rudel-pwned)',
  '`touch /tmp/rudel-pwned`',
  '; rm -rf /',
  '&& reboot',
  '| cat /etc/passwd',
  '> /tmp/x',
  '*',
  '~',
  '!history',
  'a\\b\\\\c\\',
  '--upload-pack=touch /tmp/rudel-pwned',
  '-oProxyCommand=sh',
  '/path with spaces/egirl',
  'ünïcödé ✓ 🐺',
  'mixed\'"$`\\;|&<>(){}[]*?#~=%',
]

describe('shellQuote', () => {
  test('wraps in single quotes and escapes embedded quotes', () => {
    expect(shellQuote('abc')).toBe("'abc'")
    expect(shellQuote('')).toBe("''")
    expect(shellQuote("it's")).toBe("'it'\\''s'")
    expect(shellQuote('$(x)')).toBe("'$(x)'")
  })

  test('a POSIX shell reads every hostile string back as exactly one, unchanged word', async () => {
    for (const s of HOSTILE) {
      expect(await shWords(shellQuote(s))).toEqual([s])
    }
    // ...and several, joined with spaces the way ssh joins them, stay separate words.
    expect(await shWords(HOSTILE.map(shellQuote).join(' '))).toEqual(HOSTILE)
  })

  test('refuses control characters (newline, CR, NUL, ESC, DEL, tab)', () => {
    for (const s of ['a\nb', 'a\rb', 'a\u0000b', '\u001b[31m', 'a\u007fb', 'a\tb', '\n']) {
      expect(() => shellQuote(s)).toThrow(UnsafeArgumentError)
    }
  })

  test('refuses non-strings', () => {
    expect(() => shellQuote(42 as unknown as string)).toThrow(UnsafeArgumentError)
  })
})

describe('hostArgv', () => {
  const argv = ['git', '-C', '/srv/egirl', 'fetch', 'origin']

  test('local: the argv unchanged (no shell anywhere)', () => {
    expect(hostArgv(null, argv)).toEqual(argv)
  })

  test('remote: ssh with BatchMode and ConnectTimeout, `--`, then each arg quoted', () => {
    expect(hostArgv('enakamura@192.168.72.114', argv)).toEqual([
      'ssh',
      '-o',
      'BatchMode=yes',
      '-o',
      'ConnectTimeout=10',
      'enakamura@192.168.72.114',
      '--',
      "'git'",
      "'-C'",
      "'/srv/egirl'",
      "'fetch'",
      "'origin'",
    ])
    expect(hostArgv('h', argv).slice(0, SSH_PREFIX.length)).toEqual([...SSH_PREFIX])
  })

  test('refuses a destination that ssh would read as an option, and control characters', () => {
    expect(() => hostArgv('-oProxyCommand=sh', argv)).toThrow(UnsafeArgumentError)
    expect(() => hostArgv('', argv)).toThrow(UnsafeArgumentError)
    expect(() => hostArgv('host\n', argv)).toThrow(UnsafeArgumentError)
    expect(() => hostArgv(null, ['git', 'a\nb'])).toThrow(UnsafeArgumentError)
    expect(() => hostArgv('host', ['git', 'a\nb'])).toThrow(UnsafeArgumentError)
  })
})
