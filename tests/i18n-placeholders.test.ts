import { readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import ts from 'typescript'
import { describe, expect, it } from 'vitest'
import { catalogs } from '@shared/i18n/catalog.js'
import { LOCALES } from '@shared/i18n/locale.js'

/**
 * Every `t('key', { … })` and `tp(…)` in `src/` names the placeholders its sentence has.
 *
 * `interpolate` leaves an unknown placeholder standing, and the compiler does not know which names a key
 * wants, so the two can drift without anything failing. They had: the permission dialogue asked for access
 * to `{subject}`, word for word.
 *
 * Only calls with a literal key, or a choice between two, are read. A key out of a table is not seen here.
 */

const ROOT = process.cwd()

/** `app` is filled in by `interpolate` itself. */
function placeholdersOf(text: string): string[] {
  return [...new Set([...text.matchAll(/\{(\w+)\}/g)].map((match) => match[1]!))]
    .filter((name) => name !== 'app')
    .sort()
}

function sourceFiles(): string[] {
  return readdirSync(join(ROOT, 'src'), { recursive: true, encoding: 'utf8' })
    .filter((file) => /\.tsx?$/.test(file))
    .map((file) => join(ROOT, 'src', file))
}

const messages = catalogs.en as Readonly<Record<string, string>>

/** The problems in one source text, and how many calls with placeholders were looked at. */
function check(name: string, text: string): { problems: string[]; checked: number } {
  const source = ts.createSourceFile(name, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX)
  const problems: string[] = []
  let checked = 0
  const visit = (node: ts.Node): void => {
    ts.forEachChild(node, visit)
    if (!ts.isCallExpression(node) || !ts.isIdentifier(node.expression)) return
    if (node.expression.text !== 't' && node.expression.text !== 'tp') return
    const [key, params] = node.arguments
    if (key === undefined) return
    // `t(isPopup ? 'one' : 'other', …)` has to satisfy both.
    const keys = ts.isConditionalExpression(key) ? [key.whenTrue, key.whenFalse] : [key]
    const literals = keys.filter((candidate) => ts.isStringLiteral(candidate))
    const wanted = placeholdersOf(literals.map((literal) => messages[literal.text] ?? '').join(' '))
    if (wanted.length === 0) return
    // A variable or a spread hides the names; nothing can be said about it from here.
    if (params !== undefined && !ts.isObjectLiteralExpression(params)) return
    if (params?.properties.some((property) => ts.isSpreadAssignment(property)) === true) return
    checked += 1
    const given = new Set(params?.properties.map((property) => property.name?.getText(source)))
    const missing = wanted.filter((placeholder) => !given.has(placeholder))
    if (missing.length > 0)
      problems.push(
        `${name}: ${literals.map((literal) => literal.text).join(' or ')} is missing ${missing.join(', ')}`
      )
  }
  visit(source)
  return { problems, checked }
}

describe('the placeholders of a sentence', () => {
  it('are all given a value where the sentence is used', () => {
    const results = sourceFiles().map((file) =>
      check(file.slice(ROOT.length + 1), readFileSync(file, 'utf8'))
    )
    expect(results.flatMap((result) => result.problems)).toEqual([])
    // An empty list proves nothing if the scan stopped finding the calls.
    expect(results.reduce((sum, result) => sum + result.checked, 0)).toBeGreaterThan(20)
  })

  it('are missed when a call uses another name, or none', () => {
    expect(check('a.tsx', "t('permission.asking', { site, permission })").problems).toEqual([
      'a.tsx: permission.asking is missing origin, subject'
    ])
    expect(check('a.tsx', "t('permission.asking')").problems).toHaveLength(1)
    expect(check('a.tsx', "t('permission.asking', { origin, subject: 'x' })").problems).toEqual([])
  })

  it('are the same in every language', () => {
    for (const locale of LOCALES) {
      const other = catalogs[locale] as Readonly<Record<string, string>>
      const different = Object.keys(messages).filter(
        (key) => placeholdersOf(messages[key]!).join() !== placeholdersOf(other[key] ?? '').join()
      )
      expect(different, locale).toEqual([])
    }
  })
})
