// An issue about tunnel itself, drafted for a person to file: report_issue and `tunnel report`.
// Nothing here sends anything. The draft is text and a link that opens GitHub's new-issue page
// with that text filled in, and filing it is the person's own click, after they have read what it
// says. tunnel passes through other people's sessions all day, so the text is scrubbed before it
// is shown: what is left for the person to read is what tunnel could not recognise.
//
// Pure: cli-common.ts gathers what goes in, the environment and the log, and hands it here.
import { REDACTED } from './exchanges.ts'
import { ISSUES_URL } from './package-info.ts'

/** What the agent or the person says: the three things only they know */
export interface IssueInput {
  title: string
  /** What happened, and what was expected instead */
  what: string
  /** How to make it happen again, or null */
  steps: string | null
}

/** What tunnel adds, and what it hides */
export interface IssueContext {
  /** One line each: version, Node, OS and so on */
  environment: readonly string[]
  /** The last error and warning lines of tunnel.log, oldest first */
  errors: readonly string[]
  /** Header names whose values are hidden, on top of the names that look like a secret */
  redact: readonly string[]
  /** The home directory, written as ~ wherever it appears; null leaves paths alone */
  home: string | null
}

export interface IssueDraft {
  title: string
  body: string
  /** The new-issue page with the title and body filled in, or null when that is too long a link */
  url: string | null
}

// GitHub turns away a URL much past 8 KB, and a link that half works is worse than none: the person
// would file a body cut off in the middle
export const URL_LIMIT = 8000

// A name that carries a secret whatever list it is on: anything ending in token, secret or
// password, and anything ending in -key or _key. A plain key, which is what tunnel calls a rule's
// METHOD:/path, is not one
const SECRET_NAMES = String.raw`[\w-]*(?:token|secret|password|passwd)|[\w-]*[-_]key`

/** A name as a regular expression matches it, literally */
function literal(name: string): string {
  return name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

/**
 * text with what looks like a secret hidden, and the home directory written as ~.
 *
 * A value is hidden where it sits under one of names, or under a name that looks like a secret,
 * written the three ways a report quotes one: as JSON ("authorization": "…"), as a header
 * (Authorization: …, to the end of the line or a closing quote, which is how curl -H has it) and
 * as a query or form field (access_token=…). A bearer token is hidden wherever it is. This is a
 * net, not a guarantee, which is why the person reads the draft before anything is filed.
 */
export function scrub(text: string, names: readonly string[], home: string | null): string {
  const name = `(?:${[...names.map(literal), SECRET_NAMES].join('|')})`
  let out = text
    .replace(
      new RegExp(String.raw`"(${name})"(\s*:\s*)"(?:[^"\\]|\\.)*"`, 'gi'),
      `"$1"$2"${REDACTED}"`,
    )
    .replace(
      new RegExp(String.raw`(^|[^\w-])(${name})(:[ \t]*)[^\s'"][^\n'"]*`, 'gim'),
      `$1$2$3${REDACTED}`,
    )
    .replace(new RegExp(String.raw`(^|[^\w-])(${name})=[^&\s'"#]+`, 'gim'), `$1$2=${REDACTED}`)
    .replace(/\b(Bearer)\s+[\w.~+/=-]+/gi, `$1 ${REDACTED}`)
  // The root directory is no one's name, and replacing it would turn every path into ~
  if (home !== null && home.length > 1) out = out.replaceAll(home, '~')
  return out
}

/**
 * The draft: a title, a Markdown body and the link. The body's sections are headed the way
 * .github/ISSUE_TEMPLATE/bug_report.yml labels its fields, so an issue filed from here reads like
 * one filled in by hand. A section with nothing in it is left out.
 */
export function draftIssue(input: IssueInput, context: IssueContext): IssueDraft {
  const sections: [string, string][] = [
    ['What happened', input.what],
    ['Steps to reproduce', input.steps ?? ''],
    ['Environment', context.environment.map((line) => `- ${line}`).join('\n')],
    [
      'Recent errors in tunnel.log',
      context.errors.length > 0 ? `\`\`\`text\n${context.errors.join('\n')}\n\`\`\`` : '',
    ],
  ]
  const body = scrub(
    sections
      .filter(([, text]) => text.trim() !== '')
      .map(([heading, text]) => `### ${heading}\n\n${text.trim()}`)
      .join('\n\n'),
    context.redact,
    context.home,
  )
  const title = scrub(input.title.trim(), context.redact, context.home)
  const url =
    `${ISSUES_URL}/new?title=${encodeURIComponent(title)}` + `&body=${encodeURIComponent(body)}`
  return { title, body, url: url.length > URL_LIMIT ? null : url }
}
