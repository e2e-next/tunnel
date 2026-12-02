// The draft report_issue and `tunnel report` hand a person to file: what it hides, and how it is
// laid out. Gathering what goes in is cli-common's, and tests/mcp.test.ts drives that end to end.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { draftIssue, scrub, URL_LIMIT } from '../src/issue.ts'
import { DEFAULT_REDACT_HEADERS } from '../src/models.ts'
import { ISSUES_URL } from '../src/package-info.ts'

const NAMES = DEFAULT_REDACT_HEADERS

// The three ways a report quotes a header or a field, and a bearer token wherever it is
test('scrub hides a secret written as a header, as JSON and as a query field', () => {
  for (const [given, scrubbed] of [
    ['Authorization: Bearer abc', 'Authorization: [REDACTED]'],
    ["curl -H 'cookie: a=1; b=2' https://x", "curl -H 'cookie: [REDACTED]' https://x"],
    ['{"Set-Cookie": "sid=1", "x": "y"}', '{"Set-Cookie": "[REDACTED]", "x": "y"}'],
    ['"x-api-key":"k\\"1"', '"x-api-key":"[REDACTED]"'],
    ['GET /a?access_token=t1&page=2', 'GET /a?access_token=[REDACTED]&page=2'],
    ['client_secret=s1', 'client_secret=[REDACTED]'],
    ['X-Auth-Token: t2', 'X-Auth-Token: [REDACTED]'],
    ['password: hunter2', 'password: [REDACTED]'],
    ['sent bearer eyJ.abc-d', 'sent bearer [REDACTED]'],
  ] as const) {
    assert.equal(scrub(given, NAMES, null), scrubbed, given)
  }
})

// A rule's key, a recording's session and words that merely contain a secret's name are what a
// report is about, and stay
test('scrub leaves what is not a secret alone', () => {
  for (const text of [
    '"key": "GET:/v5/feed"',
    'key: GET:api.example.com/v5/feed',
    '"session": "acct_a"',
    'tokens: 5',
    'https://api.example.com/v5/feed?page=2',
    'monkey: 1',
  ]) {
    assert.equal(scrub(text, NAMES, null), text)
  }
})

test('scrub hides a name the server was told to hide, and writes the home directory as ~', () => {
  assert.equal(scrub('X-Device: d1', [...NAMES, 'x-device'], null), 'X-Device: [REDACTED]')
  assert.equal(scrub('at /Users/me/p/a.js', NAMES, '/Users/me'), 'at ~/p/a.js')
  // The root is nobody's name
  assert.equal(scrub('at /p/a.js', NAMES, '/'), 'at /p/a.js')
})

const CONTEXT = {
  environment: ['tunnel 9.9.9', 'Node v22.18.0'],
  errors: [],
  redact: NAMES,
  home: null,
}

// Headed as the issue form labels its fields, an empty section left out, and a link that carries
// exactly the title and body
test('draftIssue lays the body out as the issue form does', () => {
  const draft = draftIssue({ title: ' t ', what: 'w\n', steps: '  ' }, CONTEXT)

  assert.equal(draft.title, 't')
  assert.equal(
    draft.body,
    '### What happened\n\nw\n\n### Environment\n\n- tunnel 9.9.9\n- Node v22.18.0',
  )
  const url = new URL(draft.url!)
  assert.equal(`${url.origin}${url.pathname}`, `${ISSUES_URL}/new`)
  assert.equal(url.searchParams.get('title'), 't')
  assert.equal(url.searchParams.get('body'), draft.body)
})

// A link GitHub would cut short is worse than none: the body is still there to paste
test('draftIssue gives no link when it would be too long', () => {
  const draft = draftIssue({ title: 't', what: 'w'.repeat(URL_LIMIT), steps: null }, CONTEXT)

  assert.equal(draft.url, null)
  assert.ok(draft.body.includes('w'.repeat(URL_LIMIT)))
})
