import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs'
import { readdir } from 'node:fs/promises'
import { join, relative, sep } from 'node:path'
import { describe, expect, it } from 'vitest'
import {
  INTERNAL_PAGES,
  INTERNAL_PAGE_INVOKE_CHANNELS,
  INVOKE_CHANNELS,
  anyInternalInvokeChannels,
  mayInternalPageInvoke
} from '@shared/ipc/channels.js'
import { invokeContract } from '@shared/ipc/contract.js'
import {
  DEFAULT_BINDINGS,
  SHORTCUT_ACTIONS,
  type ShortcutAction
} from '@shared/shortcuts/bindings.js'
import { platformSchema } from '@shared/model.js'
import { DATA_INVENTORY, NEVER_BACKED_UP, OUTSIDE_INVENTORY } from '@shared/data/inventory.js'
import {
  SECURITY_RELEVANT_SETTINGS,
  SETTINGS_KEYS,
  isSecurityRelevant
} from '@shared/settings/definitions.js'
import { menuTexts } from '@main/menu/menu-text.js'
import { LOCALES, catalogs } from '@shared/i18n/catalog.js'

/**
 * Architecture tests — fitness functions.
 *
 * These read the source rather than call it. Their job is to protect the
 * decisions that a reviewer would have to remember, and that a type checker
 * cannot see:
 *
 *   - layer boundaries (a renderer must not import the core)
 *   - dependency weight in bundles the user waits for
 *   - the sandbox rules that keep visited pages out of the core
 *   - bundle-size budgets, so a performance regression is a red test rather than
 *     a discovery months later
 *
 * A failure here is usually not a bug yet. It is the moment a rule stopped
 * holding, which is the cheapest moment to deal with it.
 */

const ROOT = process.cwd()

interface SourceFile {
  path: string
  relative: string
  text: string
}

async function collect(dir: string, extensions = ['.ts', '.tsx']): Promise<SourceFile[]> {
  const out: SourceFile[] = []
  const absolute = join(ROOT, dir)
  if (!existsSync(absolute)) return out

  const walk = async (current: string): Promise<void> => {
    for (const entry of await readdir(current, { withFileTypes: true })) {
      const full = join(current, entry.name)
      if (entry.isDirectory()) {
        await walk(full)
        continue
      }
      if (!extensions.some((extension) => entry.name.endsWith(extension))) continue
      out.push({
        path: full,
        relative: relative(ROOT, full),
        text: readFileSync(full, 'utf8')
      })
    }
  }

  await walk(absolute)
  return out
}

/**
 * Removes comments and string literals before scanning for code patterns.
 *
 * Without this, these tests are fooled by their own subject matter: the comment in
 * `main/index.ts` explaining that `crashReporter.start()` is deliberately absent
 * made the "never starts the crash reporter" test fail. A fitness function that
 * prose can trip is worse than none, because it trains people to weaken it.
 */
function codeOnly(text: string): string {
  return (
    text
      // Block comments, including the doc comments this codebase is full of.
      .replace(/\/\*[\s\S]*?\*\//g, ' ')
      // Line comments.
      .replace(/(^|[^:'"\\])\/\/[^\n]*/g, '$1')
      // String and template contents, so a URL in a message is not read as code.
      .replace(/'(?:[^'\\\n]|\\.)*'/g, "''")
      .replace(/"(?:[^"\\\n]|\\.)*"/g, '""')
      .replace(/`(?:[^`\\]|\\.)*`/g, '``')
  )
}

/**
 * Requests a piece of core source would make outside Chromium's network stack (U13).
 *
 * A call to the *global* `fetch` — not `net.fetch`, `session.fetch`, `this.#fetch` or an interface
 * method named `fetch` — and any import or `require` of Node's `http` or `https`.
 */
function networkBypasses(text: string): string[] {
  const found: string[] = []
  for (const line of codeOnly(withoutComments(text)).split('\n')) {
    // An interface or class member called `fetch`, declared with its return type.
    if (/^\s*fetch\([^)]*\)\s*:/.test(line)) continue
    if (/(?<![.\w#$])fetch\s*\(|globalThis\.fetch\b/.test(line)) found.push(line.trim())
  }
  for (const match of withoutComments(text).matchAll(
    /(?:from\s+|require\(\s*)'(?:node:)?https?'/g
  )) {
    found.push(match[0])
  }
  return found
}

/**
 * Removes comments but keeps string literals.
 *
 * For the few checks whose subject *is* a literal — a colour, a channel name — where
 * `codeOnly` would erase the very thing being asserted and the test would then pass or fail
 * for the wrong reason.
 */
function withoutComments(text: string): string {
  return text.replace(/\/\*[\s\S]*?\*\//g, ' ').replace(/(^|[^:'"\\])\/\/[^\n]*/g, '$1')
}

/** Import specifiers, value and type alike. */
function importsOf(text: string): string[] {
  const specifiers: string[] = []
  const pattern = /(?:^|\n)\s*(?:import|export)\s[^;]*?from\s+['"]([^'"]+)['"]/g
  let match: RegExpExecArray | null
  while ((match = pattern.exec(text)) !== null) specifiers.push(match[1]!)
  return specifiers
}

/** Value imports only; `import type` is erased and costs nothing at runtime. */
/** Every file under a directory, recursively. Absolute paths. */
function filesUnder(directory: string): string[] {
  const found: string[] = []
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    const path = join(directory, entry.name)
    if (entry.isDirectory()) found.push(...filesUnder(path))
    else if (entry.isFile()) found.push(path)
  }
  return found
}

/**
 * Whether a Stryker `mutate` entry still names something.
 *
 * Only the two shapes the config actually uses: a path, and a directory with `**` under it. A general
 * glob engine here would be a second implementation of Stryker's matching to keep in step — what is
 * being asked is narrower and answerable exactly: *is there anything at all behind this entry?*
 */
function matchesSomething(pattern: string): boolean {
  const [prefix] = pattern.split('**')
  if (prefix === pattern) return existsSync(join(ROOT, pattern))

  const directory = join(ROOT, prefix ?? '')
  return existsSync(directory) && containsTypeScript(directory)
}

function containsTypeScript(directory: string): boolean {
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    if (entry.isDirectory() && containsTypeScript(join(directory, entry.name))) return true
    if (entry.isFile() && entry.name.endsWith('.ts')) return true
  }
  return false
}

function valueImportsOf(text: string): string[] {
  const specifiers: string[] = []
  const pattern = /(?:^|\n)\s*import\s+(?!type\s)([^;]*?)from\s+['"]([^'"]+)['"]/g
  let match: RegExpExecArray | null
  while ((match = pattern.exec(text)) !== null) {
    const clause = match[1] ?? ''
    // `import { type A, type B } from` is also fully erased.
    const named = /\{([^}]*)\}/.exec(clause)?.[1]
    if (named !== undefined && named.trim() !== '') {
      const allTypes = named
        .split(',')
        .map((part) => part.trim())
        .filter((part) => part !== '')
        .every((part) => part.startsWith('type '))
      if (allTypes) continue
    }
    specifiers.push(match[2]!)
  }
  return specifiers
}

/**
 * What a test that reads `out/` may do with the build it finds.
 *
 * These tests used to pass whenever `out/` was absent, which made them decorative in exactly the place
 * they matter: a CI job that forgot to build, or built after testing, went green on budgets nobody had
 * measured. And locally they measured whatever `out/` happened to hold, so a bundle from last week
 * could pass or fail a budget for code that no longer exists.
 *
 * So the rule differs by where it runs. In CI a missing or stale build is a broken pipeline and fails.
 * On a developer's machine a unit-test run should not require a build, so it skips — loudly, because a
 * silent skip is the same false comfort as a silent pass.
 *
 * Pure, so the table can be asserted without a build, a clock or an environment variable.
 */
type BuildVerdict = { kind: 'check' } | { kind: 'fail' | 'skip'; reason: string }

function judgeBuild(input: {
  ci: boolean
  artifact: string
  /** Modification time of the built artifact, or `null` when it does not exist. */
  builtAt: number | null
  newestSourceAt: number
}): BuildVerdict {
  const { ci, artifact, builtAt, newestSourceAt } = input
  const problem =
    builtAt === null ? 'is missing' : builtAt < newestSourceAt ? 'is older than src/' : null
  if (problem === null) return { kind: 'check' }
  const advice = ci ? 'CI must run `pnpm build` before the tests' : 'run `pnpm build` to check it'
  return { kind: ci ? 'fail' : 'skip', reason: `${artifact} ${problem}; ${advice}` }
}

/** GitHub Actions and most other runners set `CI`; `false` and `0` are how people switch it off. */
function runningInCi(): boolean {
  const value = process.env['CI']
  return value !== undefined && value !== '' && value !== 'false' && value !== '0'
}

let newestSourceAtCache: number | undefined

/** The most recent modification anywhere under `src/`, computed once per run. */
function newestSourceAt(): number {
  newestSourceAtCache ??= Math.max(
    ...filesUnder(join(ROOT, 'src')).map((file) => statSync(file).mtimeMs)
  )
  return newestSourceAtCache
}

/**
 * When the build under `out/` was written: the file's own time, or for a directory the *oldest* file in
 * it, since one chunk left over from an earlier build is enough to make a budget check meaningless.
 */
function builtAt(path: string): number | null {
  if (!existsSync(path)) return null
  if (!statSync(path).isDirectory()) return statSync(path).mtimeMs
  const files = filesUnder(path)
  return files.length === 0 ? null : Math.min(...files.map((file) => statSync(file).mtimeMs))
}

/**
 * Fails, skips or returns, per `judgeBuild`. `skip` is the test context's, so the skip is reported
 * against the test it belongs to rather than counted as a pass.
 */
function requireFreshBuild(relativePath: string, skip: (note: string) => never): void {
  const verdict = judgeBuild({
    ci: runningInCi(),
    artifact: relativePath,
    builtAt: builtAt(join(ROOT, relativePath)),
    newestSourceAt: newestSourceAt()
  })
  if (verdict.kind === 'check') return
  if (verdict.kind === 'fail') expect.fail(verdict.reason)
  // `process.stderr` rather than `console.warn`: Vitest's default reporter does not print console output
  // from a test that ends skipped, which would leave this skip as quiet as the pass it replaces. The
  // note passed to `skip` is shown too, but only by the verbose reporter.
  process.stderr.write(`skipped: ${verdict.reason}\n`)
  skip(verdict.reason)
}

/** A workflow file with its comment lines removed, so prose about a step is not read as the step. */
function workflowCode(name: string): string {
  const text = readFileSync(join(ROOT, '.github/workflows', name), 'utf8')
  return text
    .split('\n')
    .filter((line) => !/^\s*#/.test(line))
    .join('\n')
}

/**
 * `IN_PLACE_UPDATES` as `UpdateService.ts` declares it, one boolean per platform.
 *
 * Read from the source like everything else here. A missing row fails rather than reading as
 * `false`: a reshaped table would otherwise make the couplings below pass by finding nothing.
 */
function inPlaceUpdatesInSource(): Record<'darwin' | 'win32' | 'linux', boolean> {
  const source = withoutComments(
    readFileSync(join(ROOT, 'src/main/updates/UpdateService.ts'), 'utf8')
  )
  const table = /\bIN_PLACE_UPDATES\b[^=]*=\s*\{([^}]*)\}/.exec(source)?.[1] ?? ''
  const row = (platform: string): boolean => {
    const value = new RegExp(`(?:^|[\\s,])${platform}:\\s*(true|false)\\b`).exec(table)?.[1]
    expect(value, `IN_PLACE_UPDATES has no literal row for ${platform}`).toBeDefined()
    return value === 'true'
  }
  return { darwin: row('darwin'), win32: row('win32'), linux: row('linux') }
}

/** The jobs of a workflow by name, each as the text of its block. Two-space indentation, as written. */
function workflowJobs(code: string): Map<string, string> {
  const jobs = new Map<string, string>()
  const body = code.split(/^jobs:\s*$/m)[1] ?? ''
  const parts = body.split(/^ {2}([\w-]+):\s*$/m)
  for (let index = 1; index < parts.length; index += 2) jobs.set(parts[index]!, parts[index + 1]!)
  return jobs
}

describe('layer boundaries', () => {
  it('keeps shared code free of Electron', async () => {
    // `shared` is imported by the renderer, which has no Electron API. An import
    // here would either fail to bundle or silently pull the main-process surface
    // into a sandboxed page.
    for (const file of await collect('src/shared')) {
      expect(importsOf(file.text), file.relative).not.toContain('electron')
    }
  })

  it('keeps shared code free of Node built-ins', async () => {
    for (const file of await collect('src/shared')) {
      const nodeImports = importsOf(file.text).filter((spec) => spec.startsWith('node:'))
      expect(nodeImports, file.relative).toEqual([])
    }
  })

  it('does not let the renderer import the main process', async () => {
    // The renderer is sandboxed web content. Reaching into the core would either
    // fail at runtime or, worse, work.
    for (const file of await collect('src/renderer')) {
      for (const specifier of importsOf(file.text)) {
        expect(specifier, `${file.relative} imports ${specifier}`).not.toMatch(/^@main\//)
        expect(specifier, `${file.relative} imports ${specifier}`).not.toMatch(/\/main\//)
        expect(specifier, `${file.relative} imports ${specifier}`).not.toBe('electron')
      }
    }
  })

  it('does not let the main process import renderer code', async () => {
    for (const file of await collect('src/main')) {
      for (const specifier of importsOf(file.text)) {
        expect(specifier, `${file.relative} imports ${specifier}`).not.toMatch(/@renderer\//)
      }
    }
  })

  it('keeps the preload free of Node built-ins beyond what a sandbox allows', async () => {
    // A sandboxed preload can require only a small set of modules; anything else
    // builds cleanly and fails at runtime.
    const allowed = new Set(['electron'])
    for (const file of await collect('src/preload')) {
      for (const specifier of valueImportsOf(file.text)) {
        if (specifier.startsWith('.') || specifier.startsWith('@shared/')) continue
        expect(allowed.has(specifier), `${file.relative} imports ${specifier}`).toBe(true)
      }
    }
  })

  it('keeps the window seams free of Electron at runtime', () => {
    /*
      `window-seams.ts` read the pointer through `screen` from 'electron', so no test could build the seams
      without an Electron process — and the wiring stayed untested exactly where the fold-away defect sat
      (ownership plan U6). The pointer is now a `WindowInternals` capability. A type import stays allowed,
      as in `window-options.ts`: it is erased before anything runs.
    */
    const text = readFileSync(join(ROOT, 'src/main/browser/window-seams.ts'), 'utf8')
    expect(valueImportsOf(text), 'window-seams.ts imports Electron at runtime').not.toContain(
      'electron'
    )
  })

  it('keeps the window-event handlers free of Electron', () => {
    /*
      `window-events.ts` is nine OS reactions lifted out of `BrowserWindowController`, and the *only* reason
      they can be tested at all is that none of them names an Electron type: the window arrives as
      `WindowEventHost`, whose members are declared as the smallest shape that satisfies them, so a test
      writes `{ cancel() {} }` where the controller passes a `TabDragController`. The controller itself is
      on the coverage exclude list because it needs a browser process — that is the cost the extraction was
      paying down.

      One `import { BrowserWindow } from 'electron'` puts the file straight back on the wrong side of that
      line, and it would look like a convenience rather than a reversal. Nothing else notices: the module
      still compiles, the nine handlers still run, and the tests that drive them with a literal quietly
      become the last ones anybody can write here.

      Same instrument as the preload rule above, aimed at a different boundary — and extended to the two
      identifiers, because `import type { BrowserWindow }` erases at runtime while still being the coupling
      this refuses.
    */
    const path = join(ROOT, 'src/main/browser/window-events.ts')
    expect(
      existsSync(path),
      'window-events.ts moved; this rule moved with it or died with it'
    ).toBe(true)
    const text = readFileSync(path, 'utf8')

    expect(valueImportsOf(text), 'window-events.ts imports Electron').not.toContain('electron')
    expect(importsOf(text), 'even a type import couples these handlers to Electron').not.toContain(
      'electron'
    )
    // Code only: the docblock names `BrowserWindowController` and would otherwise fail this itself, which
    // is how a rule gets reworded until it means nothing.
    const code = codeOnly(text)
    expect(code, 'a window-event handler reaches for a BrowserWindow').not.toMatch(/BrowserWindow/)
    expect(code, 'a window-event handler reaches for webContents').not.toMatch(/webContents/i)
  })
})

/**
 * Where a piece of main-process code asks a view whether it still has a page, other than through
 * `liveContentsOf` (`src/main/browser/view-contents.ts`).
 *
 * Two shapes. Straight off the property — `view.webContents.isDestroyed()` — and off a name that was
 * just read from a view's `webContents` and is asked `isDestroyed()` within the next few lines, which is
 * how `Tab` wrote it six times. Code only, so the helper's own docblock naming the pattern is no
 * finding.
 */
function emptiedViewReads(text: string): string[] {
  const code = codeOnly(text)
  const found = [...code.matchAll(/\.webContents\s*\??\.\s*isDestroyed\s*\(/g)].map((m) => m[0])
  const lines = code.split('\n')
  for (const [index, line] of lines.entries()) {
    const read = /(?:const|let)\s+(\w+)\s*=\s*[\w.#?()]*[vV]iew\s*\??\.\s*webContents\s*$/.exec(
      line
    )
    if (read === null) continue
    const asked = new RegExp(`\\b${read[1] ?? ''}\\s*\\??\\.\\s*isDestroyed\\s*\\(`)
    const next = lines.slice(index + 1, index + 13)
    if (next.some((later) => asked.test(later))) found.push(line.trim())
  }
  return found
}

describe('views Electron has emptied', () => {
  /*
    A view's `webContents` is `undefined` once its page has gone, whatever Electron's typings say — the getter
    reads a weak pointer, and the pointer is gone before `destroyed` is emitted. A guard written as
    `view.webContents.isDestroyed()` therefore never gets to say "gone": by then there is nothing to ask, and
    the guard is the exception. Closing a tile from its bar met it first, because the close contract finishes
    a tab from inside `destroyed` and `Tab.destroy` asked the view once more (v0.22.0-ALPHA, a main-process
    error dialogue). A discarded tab holds such a view until it is woken, so relayouts, broadcasts and the
    unloading sweep would have met it too.

    `liveContentsOf` answers both cases, and this keeps it the only thing that asks. The rule covers the
    window's own `webContents` as well: nothing here needs to ask it, `window.isDestroyed()` is the question.
  */
  it('asks whether a view still has a page only through liveContentsOf', async () => {
    const helper = join('src', 'main', 'browser', 'view-contents.ts')
    const offenders: string[] = []
    for (const file of await collect('src/main')) {
      if (file.relative === helper) continue
      for (const read of emptiedViewReads(file.text)) offenders.push(`${file.relative}: ${read}`)
    }
    expect(offenders, 'use liveContentsOf(view) from view-contents.ts').toEqual([])
  })

  it('would notice either shape, and not the helper or a captured contents', () => {
    expect(emptiedViewReads('if (tab.view.webContents.isDestroyed()) return')).toHaveLength(1)
    expect(emptiedViewReads('if (view.webContents?.isDestroyed()) return')).toHaveLength(1)
    expect(
      emptiedViewReads('const wc = this.view.webContents\n    if (wc.isDestroyed()) return')
    ).toHaveLength(1)
    expect(
      emptiedViewReads('const page = host.tab(id)?.view.webContents\nif (page.isDestroyed()) {}')
    ).toHaveLength(1)
    expect(
      emptiedViewReads('const wc = liveContentsOf(this.view)\nif (wc === null) return')
    ).toEqual([])
    // A contents captured while it was live stays safe to ask: `isDestroyed` is the one call a destroyed
    // `WebContents` answers.
    expect(emptiedViewReads('setTimeout(() => {\n  if (wc.isDestroyed()) return\n})')).toEqual([])
    expect(emptiedViewReads('// view.webContents.isDestroyed() is the shape refused')).toEqual([])
  })
})

describe('ownership of tab groups', () => {
  /*
    The two rules that stand in for the test that cannot be written.

    The reported defect — dissolve a group in a tiled window, and the chip is back within a frame —
    was in neither controller. It was in the wiring: a group was the only place a tiled layout could
    be written down, so the automation that maintains the tiling reached into the book of groups, and
    reaching into it meant creating one and pulling loose tabs into it. Membership changed because
    panes moved (R1, R2, R3).

    A test over the round that did it is what one would want, and it is not available: the round lives
    in `BrowserWindowController`, which needs a browser process and is on the coverage exclude list in
    `vitest.config.ts` for that reason. So the guarantee is moved into the *declarations* instead —
    the capability is absent rather than unused — and these two tests are what keeps it absent. KTD1
    chose exactly this over a behavioural test, on the grounds that a capability the host does not
    have cannot be misused and the proof is a type check rather than a test run. That argument only
    holds while something notices the capability coming back.

    Both hosts, not one. Recording a tiling moved to `ArrangementController`, but *applying* one
    stayed with `TileOccupancyController`, which still has a group edge — so guarding the arrangement
    host alone would guard half the surface, and the Risks section of the plan says so in as many
    words: "the entkopplung is a narrowing, not a separation".

    Read against `codeOnly`, which strips string literals as well as comments. That is the right
    helper here and the wrong one two assertions down: both files argue about tab groups at length in
    their docblocks — that is the point of them — so a check over the raw text would fail on the prose
    that explains the rule. The import check is the exception, because a module specifier *is* a
    string literal, and it uses `withoutComments`.
  */
  /** Every group-flavoured identifier in a file's code, comments and literals removed. */
  const groupWords = (code: string): string[] => [
    ...new Set([...code.matchAll(/\w*[Gg]roup\w*/g)].map((match) => match[0]))
  ]

  it('gives the arrangement host no path to a tab group', () => {
    const path = join(ROOT, 'src/main/browser/ArrangementController.ts')
    expect(
      existsSync(path),
      'ArrangementController moved; this rule moved with it or died with it'
    ).toBe(true)
    const text = readFileSync(path, 'utf8')
    const code = codeOnly(text)

    // The subject has to still be here, or the rule would pass loudest on the file that no longer
    // declares the thing it is about.
    expect(code, 'ArrangementHost is not declared here any more').toMatch(
      /interface ArrangementHost/
    )

    /*
      Every group word rather than the three names KTD1 lists (`TabGroupBook`, `groups`, `TabGroup`).
      The three are what the path looked like the first time; a fourth spelling — `tabGroups`,
      `groupOfTab`, `GroupId` — reopens it just as well, and a rule that names its three would go on
      passing beside it.
    */
    expect(groupWords(code), 'the arrangement host can reach a tab group again').toEqual([])

    /*
      And not as a type import either, which is the one form that leaves no trace above: `import type`
      is erased before anything runs, so a `TabGroup` parameter added here would cost nothing at
      runtime and would still be the coupling this refuses. Matched on the specifier, so it uses the
      helper that keeps string literals.
    */
    for (const specifier of importsOf(withoutComments(text))) {
      expect(specifier, `ArrangementController imports ${specifier}`).not.toMatch(
        /tabgroups|TabGroup/i
      )
    }

    /*
      The carve-out, asserted rather than assumed. The host holds its own `ArrangementBook`, and a
      blanket ban on the word "book" — the shape the plan first proposed — would have fired on it. The
      assertion is here so the rule cannot be "satisfied" by taking the host's own carrier away.
    */
    expect(code, 'the host lost its own book, which is not what this rule asks for').toMatch(
      /book:\s*ArrangementBook/
    )

    /*
      Deliberately nothing about how many members the interface has. It is six, KTD1 said five, and
      `liveTabIds()` is the sixth for a structural reason the docblock sets out: a recording worth
      restoring is one whose tabs are *not* in tiles, so the live set cannot be derived from the tiled
      and hidden ones. A count here would have made that correction look like a violation.
    */
  })

  it('leaves the occupancy host one group question and no group answer', () => {
    const path = join(ROOT, 'src/main/browser/TileOccupancyController.ts')
    expect(
      existsSync(path),
      'TileOccupancyController moved; this rule moved with it or died with it'
    ).toBe(true)
    const text = readFileSync(path, 'utf8')
    const code = codeOnly(text)

    /*
      The interface body alone for the capability rule, because that is where a capability is granted.
      Taken out of `codeOnly` text, so the members are what is left after the docblocks go.
    */
    const body = /export interface TileOccupancyHost\s*\{([\s\S]*?)\n\}/.exec(code)?.[1]
    expect(body, 'TileOccupancyHost is not declared here any more').toBeDefined()

    /*
      One predicate, and it is a question: *is this tab folded away?* Everything else about a group —
      the book, the membership, the collapsed flag — is `TabGroupController`'s, and the fold reaches
      the panes through `releaseTiles` in `window-seams.ts` rather than through anything here (KTD5).

      Matched on "group" and on "collapse" together. Only the second one catches the member that
      exists, and only the first catches the member that must not appear: `tabGroups: TabGroupBook`
      would be the whole defect back, and it does not contain the word "collapse".
    */
    const groupCapabilities = [
      ...new Set([...(body ?? '').matchAll(/\w*(?:[Gg]roup|[Cc]ollaps)\w*/g)].map((m) => m[0]))
    ]
    expect(
      groupCapabilities,
      'the occupancy host gained a way to read or write groups beyond the hidden-ness question'
    ).toEqual(['isHiddenByCollapse'])

    // A question, so it answers something rather than doing something. A `void` here would be a write
    // wearing the name of a read.
    expect(body, 'isHiddenByCollapse stopped being a predicate').toMatch(
      /isHiddenByCollapse\([^)]*\):\s*boolean/
    )

    // And the rest of the file, so the controller cannot go round its own host — the group book is
    // importable from `../data/TabGroupStore.js` and nothing but this stops it.
    expect(groupWords(code), 'the occupancy controller names a tab group outside its host').toEqual(
      []
    )
    for (const specifier of importsOf(withoutComments(text))) {
      expect(specifier, `TileOccupancyController imports ${specifier}`).not.toMatch(
        /tabgroups|TabGroup/i
      )
    }
  })
})

describe('bundle weight', () => {
  it('keeps zod out of every module the renderer imports at runtime', async () => {
    // Importing a pure helper from a module that also holds schemas dragged the
    // whole validation library into the UI bundle once already — about half a
    // megabyte of startup parse work, felt most on the machines that can least
    // afford it. This is the test that keeps it out.
    const rendererFiles = await collect('src/renderer')
    const reachable = new Set<string>()

    const resolveShared = (specifier: string): string | null => {
      if (!specifier.startsWith('@shared/')) return null
      const withoutAlias = specifier.replace('@shared/', 'src/shared/').replace(/\.js$/, '.ts')
      return existsSync(join(ROOT, withoutAlias)) ? withoutAlias : null
    }

    const visit = (file: SourceFile): void => {
      for (const specifier of valueImportsOf(file.text)) {
        const resolved = resolveShared(specifier)
        if (resolved === null || reachable.has(resolved)) continue
        reachable.add(resolved)
        visit({
          path: join(ROOT, resolved),
          relative: resolved,
          text: readFileSync(join(ROOT, resolved), 'utf8')
        })
      }
    }

    for (const file of rendererFiles) visit(file)
    expect(reachable.size, 'expected the renderer to import something from shared').toBeGreaterThan(
      0
    )

    for (const module of reachable) {
      const text = readFileSync(join(ROOT, module), 'utf8')
      expect(valueImportsOf(text), `${module} is reachable from the renderer`).not.toContain('zod')
    }
  })

  it('holds the built renderer bundles to a size budget', (context) => {
    // Fails in CI and skips locally when the build is missing or stale; see `judgeBuild`.
    requireFreshBuild('out/renderer/assets', context.skip)
    const assets = join(ROOT, 'out/renderer/assets')

    /**
     * First match wins, and the last entry is a catch-all.
     *
     * The catch-all is the point. An earlier version listed only the entries it knew about,
     * so every code-split chunk Rollup decided to emit — `omnibox`, `layout`, `catalog`,
     * and later `overlay` — was covered by nothing but the 320 kB aggregate. A chunk can
     * triple in size without crossing an aggregate that large, which is precisely the
     * regression a budget is supposed to catch.
     */
    const budgets: Array<{ match: RegExp; maxKb: number; note: string }> = [
      { match: /^index-.*\.js$/, maxKb: 60, note: 'chrome UI' },
      { match: /^overlay-.*\.js$/, maxKb: 20, note: 'overlay surface, one per window' },
      {
        match: /^vendor-preact-.*\.js$/,
        maxKb: 24,
        note: 'Preact with compat, shared between entries'
      },
      { match: /\.css$/, maxKb: 24, note: 'stylesheet' },
      /*
        Raised from 40 kB once, and only the catalogue chunk is near it.

        Forty-four keys arrived in two locales for the password vault — the lock, the master password, the
        CSV import and the vault reset — which is eighty-eight sentences, and several of them are long
        because being brief about them would mean being vague. `protection.keystore` has to say that anyone
        already signed in as this user can read the vault; `resetVaultConfirm` has to say in one breath that
        a copy is worth keeping and unreadable without the password just forgotten. Those are the sentences
        the feature exists to be honest with, and shortening them is the wrong saving.

        What would lower it rather than raise it again: the catalogue is one chunk holding *both* locales,
        and a renderer only ever renders one. Splitting it per locale and importing the chosen one would
        roughly halve this and is a real change with a real risk — the chunk is fetched before first paint —
        so it belongs in its own pass rather than smuggled in with a feature. What would not justify another
        raise: more keys for a screen nobody has designed yet.

        ## Raised to 48 kB, and what the raise admits

        Sixteen keys in two locales for two surfaces that exist and are reachable: the blocker menu behind
        the address-bar shield (its per-site switch, and the user's own rules, which nothing could display
        before) and the dialogue that asks about a popup or redirect nobody requested. That clears the bar
        the paragraph above sets — these are not keys for an undesigned screen — and it is still the second
        raise, so it is worth naming what the number is really measuring.

        **Five of the sixteen are read only by the main process.** `blocker.enabledOnSite`,
        `nothingBlockedYet`, `noRules`, `openSettings` and `forgetSiteRules` are used by
        `menu/blocker-menu-items.ts` and by nothing else — a native menu is built in the core, so every
        renderer downloads and parses those sentences for a surface it cannot draw. That is not something
        this change introduced: it is true of every `menu.*` key in the catalogue, which is most of the file.
        `settings-text.ts` already argues the whole case and solves it for the settings screen by keeping
        that prose in the core.

        So there are now two structural fixes available, either of which would bring this well under 40 kB
        and both of which are their own pass: the per-locale split named above, and a core-side catalogue
        for strings only the core renders, on the precedent `settings-text.ts` set. Whoever hits this budget
        next should do one of them rather than raise the number a third time.

        ## Hit again, and answered with the core-side catalogue

        The update check's release-page sentences for Windows and Linux took the chunk to 48.18 kB. Instead
        of a third raise, every `updates.*` sentence that only its native message boxes show moved to
        `main/updates/update-text.*`, which brought it to 44.20 kB; `updates.checkNow` stayed, because the
        settings screen renders it. The `menu.*` keys are the obvious next candidates for the same move.

        ## Hit a fourth time, and the menus followed

        The autofill suggestion list took the chunk to 48.84 kB. The native menus' labels — every `menu.*` key
        no renderer or shared module reads, and the blocker menu's nine — moved to `main/menu/menu-text.*`,
        which brought it to 43.96 kB; the main-process bundle did not move, because it held those strings
        already. What stayed (`menu.view.zoom*`, `menu.window`, `menu.tools.downloads`, `menu.split.layout*`)
        stayed because a renderer draws it; the test below keeps the moved keys out of every bundle. The
        per-locale split named above is the structural fix still left.

        ## Split per locale, and held per locale

        At 47.18 kB, with Phase D's text still to come and KTD20 ruling out a raise, the split was done
        (`shared/i18n/load-catalog.ts`): one `import()` per locale, so the bundler emits `catalog.en-….js`
        and `catalog.de-….js`, measured at 22.08 and 24.53 kB. And it went further than halving what a
        renderer loads. The chrome UI, the overlay and every privileged page get their language from the
        core over `i18n:getCatalog`, as they always did, so they now load no catalogue chunk at all; only
        the two pages without a bridge load one, the one their `lang=` names. The test after next checks
        the source cannot reach a catalogue statically, and the one after that that the built chunks hold
        one language each.

        So each chunk is held to 30 kB, and that is a cut rather than a raise. The 48 kB was what every
        renderer paid before its first paint; 30 kB is the most the one renderer that loads a catalogue at
        all can pay now. It leaves about 5.5 kB for German, the longer of the two and the one that reaches
        the line first — room for Phase D's sentences, and not so much that a third locale's worth of
        prose could slip in unremarked. Whoever reaches it next has the lever `settings-text.*`,
        `update-text.*` and `menu-text.*` already use: text only the core shows goes to the core.
      */
      {
        match: new RegExp(`^catalog\\.(${LOCALES.join('|')})-.*\\.js$`),
        maxKb: 30,
        note: 'message catalogue, one locale'
      },
      { match: /\.js$/, maxKb: 40, note: 'shared chunk' }
    ]

    const files: string[] = []
    const walk = (dir: string): void => {
      for (const name of readdirSync(dir)) {
        const full = join(dir, name)
        if (statSync(full).isDirectory()) walk(full)
        else files.push(full)
      }
    }
    walk(assets)
    expect(files.length, 'a build with no assets is a broken build').toBeGreaterThan(0)

    // One chunk per locale, so the per-locale budget cannot pass by measuring nothing: a catalogue
    // merged back into one chunk, or into another, would leave a locale here without its file.
    const catalogueChunks = files
      .map((file) => file.split('/').pop() ?? '')
      .filter((name) => name.startsWith('catalog'))
      .map((name) => name.replace(/-[^-]+\.js$/, ''))
      .sort()
    expect(catalogueChunks).toEqual(LOCALES.map((locale) => `catalog.${locale}`).sort())

    for (const file of files) {
      const name = file.split('/').pop() ?? ''
      const budget = budgets.find((candidate) => candidate.match.test(name))
      // No asset gets to be unbudgeted: a new kind of output should force a decision about
      // how big it is allowed to be, not slip through as "not covered by any pattern".
      expect(budget, `${name} matches no size budget`).toBeDefined()
      if (budget === undefined) continue

      // Decimal kB, same unit as the Vite build log and scripts/metrics.mjs.
      const kb = statSync(file).size / 1000
      expect(kb, `${budget.note}: ${name} is ${kb.toFixed(0)} kB`).toBeLessThan(budget.maxKb)
    }
  })

  it('lets no renderer reach a catalogue except through the per-locale loader', () => {
    /*
      What the per-locale split rests on, checked in the source where it would be undone.

      Rollup emits a module as a chunk of its own only while every path to it is an `import()`. One static
      import of `catalog.ts` — which names both locales eagerly, for the core — from anything a renderer
      reaches would put both languages back into a chunk every renderer loads before it paints, and the
      build would say nothing. A renderer imports `locale.ts` for the machinery and `load-catalog.ts` for
      the messages; type imports are erased and do not count.

      Followed through relative specifiers and re-exports as well as the aliases, because the path back to
      a catalogue would most likely run through a shared module, not a renderer file.
    */
    const aliases: Array<[string, string]> = [
      ['@shared/', 'src/shared/'],
      ['@renderer/', 'src/renderer/src/'],
      ['@renderer-shared/', 'src/renderer/shared/'],
      ['@renderer-internal/', 'src/renderer/internal/']
    ]
    const resolveFrom = (from: string, specifier: string): string | null => {
      const alias = aliases.find(([prefix]) => specifier.startsWith(prefix))
      const base =
        alias !== undefined
          ? join(ROOT, alias[1], specifier.slice(alias[0].length))
          : specifier.startsWith('.')
            ? join(from, '..', specifier)
            : null
      if (base === null) return null
      for (const candidate of [
        base.replace(/\.js$/, '.ts'),
        base.replace(/\.js$/, '.tsx'),
        `${base}.ts`,
        `${base}.tsx`
      ]) {
        if (existsSync(candidate) && statSync(candidate).isFile()) return candidate
      }
      return null
    }
    // Value imports, bare imports and value re-exports; an `import()` has no `from` and is not an edge.
    const staticEdges = (text: string): string[] => {
      const code = withoutComments(text)
      const reExports = [
        ...code.matchAll(/(?:^|\n)\s*export\s+(?!type\s)([^;]*?)from\s+['"]([^'"]+)['"]/g)
      ]
        .filter((match) => {
          // `export { type A } from` is erased exactly like its import twin; `export *` is not.
          const named = (/\{([^}]*)\}/.exec(match[1] ?? '')?.[1] ?? '')
            .split(',')
            .map((part) => part.trim())
            .filter((part) => part !== '')
          return named.length === 0 || !named.every((part) => part.startsWith('type '))
        })
        .map((match) => match[2]!)
      const bare = [...code.matchAll(/(?:^|\n)\s*import\s+['"]([^'"]+)['"]/g)].map(
        (match) => match[1]!
      )
      return [...valueImportsOf(code), ...reExports, ...bare]
    }

    const reached = new Set<string>()
    const visit = (file: string): void => {
      for (const specifier of staticEdges(readFileSync(file, 'utf8'))) {
        const target = resolveFrom(file, specifier)
        if (target === null || reached.has(target)) continue
        reached.add(target)
        visit(target)
      }
    }
    for (const file of filesUnder(join(ROOT, 'src/renderer'))) {
      if (/\.tsx?$/.test(file) && !file.endsWith('.d.ts')) visit(file)
    }

    const i18n = [...reached]
      .filter((file) => file.includes(`${sep}shared${sep}i18n${sep}`))
      .map((file) => relative(ROOT, file).split(sep).join('/'))
      .sort()
    // Not vacuous: the renderers do reach the machinery and the loader.
    expect(i18n).toContain('src/shared/i18n/locale.ts')
    expect(i18n).toContain('src/shared/i18n/load-catalog.ts')
    expect(
      i18n.filter((file) => /\/catalog(\.\w+)?\.ts$/.test(file)),
      'a renderer imports a catalogue statically'
    ).toEqual([])

    // And the loader reaches each locale the way that makes it a chunk: through `import()`, by name.
    const loader = readFileSync(join(ROOT, 'src/shared/i18n/load-catalog.ts'), 'utf8')
    for (const locale of LOCALES) expect(loader).toContain(`import('./catalog.${locale}.js')`)
  })

  it('builds each locale into its own chunk and no other', (context) => {
    /*
      The same claim, read off the build: every message a locale does not share with another is in that
      locale's chunk, and no other file carries even half of them. Not none: the bookmarks and downloads
      pages' sentences are still staged in `pending-messages.ts` in both languages although the catalogue
      has them word for word — 73 of German's 396 at the split, a leftover that module's own header says
      should go — and the media panel names a few. A catalogue that crept into another chunk would bring
      all of them.
    */
    requireFreshBuild('out/renderer/assets', context.skip)
    const files = filesUnder(join(ROOT, 'out/renderer')).filter((file) => file.endsWith('.js'))

    for (const locale of LOCALES) {
      const others = new Set(
        LOCALES.filter((other) => other !== locale).flatMap((other) =>
          Object.values(catalogs[other])
        )
      )
      const own = Object.values(catalogs[locale]).filter((message) => !others.has(message))
      expect(own.length, `${locale} has no message of its own`).toBeGreaterThan(100)

      const carriers = files
        .map((file) => {
          const text = readFileSync(file, 'utf8')
          const found = own.filter((message) => text.includes(JSON.stringify(message))).length
          return { name: relative(join(ROOT, 'out/renderer'), file), found }
        })
        .filter(({ found }) => found > own.length / 2)
      expect(carriers.map(({ name }) => name.replace(/-[^-]+\.js$/, ''))).toEqual([
        `assets/catalog.${locale}`
      ])
      expect(carriers[0]?.found, `${locale}'s chunk is missing its own messages`).toBe(own.length)
    }
  })

  it('keeps the labels only the core shows out of every renderer bundle', (context) => {
    /*
      What the move to `main/menu/menu-text.*` bought, checked where it is paid for.

      The budget above only notices when the chunk is too big; it would stay green if a menu label crept
      back into the catalogue with room to spare, and every renderer would be downloading it again. So the
      built output is searched for each moved key, quoted as a bundler emits an object key with a dot in it.
    */
    requireFreshBuild('out/renderer', context.skip)
    const keys = Object.keys(menuTexts.en)
    expect(keys.length).toBeGreaterThan(0)

    const found = filesUnder(join(ROOT, 'out/renderer')).flatMap((file) => {
      const text = readFileSync(file, 'utf8')
      return keys
        .filter((key) => ["'", '"', '`'].some((quote) => text.includes(`${quote}${key}${quote}`)))
        .map((key) => `${key} in ${relative(ROOT, file)}`)
    })
    expect(found).toEqual([])
  })

  it('keeps the preload bundle self-contained', (context) => {
    requireFreshBuild('out/preload/index.cjs', context.skip)
    const preload = join(ROOT, 'out/preload/index.cjs')
    const text = readFileSync(preload, 'utf8')
    const requires = [...text.matchAll(/require\("([^"]+)"\)/g)].map((m) => m[1])
    // A sandboxed preload cannot require a relative chunk; a shared chunk here
    // would build fine and fail at runtime.
    expect(requires.filter((spec) => spec?.startsWith('.'))).toEqual([])
  })
})

describe('sandbox rules', () => {
  it('creates every web view sandboxed, with context isolation and no Node', () => {
    // Built in one place, for a new tab and for a discarded one coming back (U15).
    const tab = readFileSync(join(ROOT, 'src/main/browser/tab-view.ts'), 'utf8')
    expect(tab).toMatch(/sandbox:\s*true/)
    expect(tab).toMatch(/contextIsolation:\s*true/)
    expect(tab).toMatch(/nodeIntegration:\s*false/)
    expect(tab).toMatch(/nodeIntegrationInSubFrames:\s*false/)
    expect(tab).toMatch(/webSecurity:\s*true/)
  })

  it('refuses a navigation to an internal address that the core did not start', () => {
    /*
      The one security hole this project shipped with, and it was an absence rather than a mistake.

      The per-page privilege table decides what an internal page may *call* from the page's own
      address. Nothing decided who may *open* one. There was no `will-navigate` handler anywhere in
      the repository — zero occurrences — so `location.href = <the settings address>` on any visited
      site put that site's tab on the settings page, and the document that came back held the settings
      channels. `setWindowOpenHandler` denied every `window.open`, which is exactly why nobody looked
      further: the obvious route was closed and three others were not.

      Asserted structurally because the subscription is in a file no unit test can construct — `Tab.ts`
      needs a browser process. What the subscriptions *decide* is `navigation-policy.ts`, which
      `tests/navigation-policy.test.ts` covers case by case. This half only asserts that the two events
      are still wired to it and that the answer is still acted on.
    */
    const tab = withoutComments(readFileSync(join(ROOT, 'src/main/browser/Tab.ts'), 'utf8'))
    // `will-frame-navigate` is the documented superset of `will-navigate`: main frame and subframes.
    expect(tab, 'no will-frame-navigate subscription').toMatch(/on\('will-frame-navigate'/)
    // A remote server answering `Location:` with an internal address arrives here instead.
    expect(tab, 'no will-redirect subscription').toMatch(/on\('will-redirect'/)
    expect(tab, 'the decision must come from navigation-policy.ts').toMatch(/decideTabNavigation\(/)
    expect(tab, 'the refusal never reaches preventDefault').toMatch(/\.prevent\(\)/)
  })

  it('builds every browser window through the one options function', async () => {
    /*
      The sandbox, isolation and Node settings themselves are asserted by `tests/window-options.test.ts`
      against the real options. Grepping `window-options.ts` for them used to sit here too; it broke the
      mutation run, which reads an instrumented copy of that file, and it proved nothing the unit test
      does not. What only a grep can catch is a second window built with inline options.
    */
    // A second `new BrowserWindow({ … })` with its own `webPreferences` would be a window nothing
    // above covers, and it would look perfectly ordinary in review.
    for (const file of await collect('src/main')) {
      const code = codeOnly(file.text)
      const constructions = code.match(/new BrowserWindow\(/g) ?? []
      if (constructions.length === 0) continue
      expect(file.relative).toBe('src/main/browser/BrowserWindowController.ts')
      expect(code, 'must use chromeWindowOptions rather than an inline literal').toMatch(
        /new BrowserWindow\(\s*chromeWindowOptions\(/
      )
    }
  })

  it('keeps the public-suffix table out of the preload', (context) => {
    /*
      The preload runs in every renderer, so every byte of it is parse work on every page load.

      It carried the whole eTLD list once, and by a route nobody would guess: it imported
      `fingerprint/plan.ts` for a channel name and a type guard, that reaches `seed.ts` — which needs
      `registrableDomain` to derive a per-site seed — and that carries the table. Four kilobytes of
      suffixes the preload never consults, and the size metric had already reached its ceiling because
      of it. The two wire pieces now live in `fingerprint/wire.ts`.

      Checked against the built bundle rather than against imports, because the failure is about what
      ends up in the file: a future import three modules deep would reintroduce it just as invisibly.
    */
    requireFreshBuild('out/preload/index.cjs', context.skip)
    const bundle = join(ROOT, 'out/preload/index.cjs')
    const text = readFileSync(bundle, 'utf8')
    expect(text, 'the preload must not carry the eTLD list').not.toContain('co.uk')
    // And the thing it *does* need is still there, so this cannot pass by the preload shrinking to
    // nothing.
    expect(text).toContain('tessera:fingerprint-plan')
  })

  it('never enables remote module or insecure content', async () => {
    for (const file of await collect('src/main')) {
      const code = codeOnly(file.text)
      expect(code, file.relative).not.toMatch(/enableRemoteModule:\s*true/)
      expect(code, file.relative).not.toMatch(/allowRunningInsecureContent:\s*true/)
      expect(code, file.relative).not.toMatch(/webSecurity:\s*false/)
      expect(code, file.relative).not.toMatch(/nodeIntegration:\s*true/)
    }
  })

  it('exposes nothing to a renderer without deciding its role first', () => {
    const preload = readFileSync(join(ROOT, 'src/preload/index.ts'), 'utf8')
    // Every exposure has to sit behind the role check; an unconditional one would
    // hand the full bridge to a visited page.
    const exposures = [...preload.matchAll(/exposeInMainWorld/g)].length
    expect(exposures).toBeGreaterThan(0)
    expect(preload).toMatch(/if \(role === 'chrome'\)/)
    // The second gate is now which page it is, not merely that it is internal — a bridge built
    // from a page name rather than from a class of page. An unconditional `else` here would hand
    // a visited site whichever allowlist happened to be first.
    expect(preload).toMatch(/else if \(internalPage !== null\)/)
    expect(preload).toMatch(/mayInternalPageInvoke\(internalPage, channel\)/)
  })

  it('defaults an unknown preload role to the restrictive one', () => {
    const preload = readFileSync(join(ROOT, 'src/preload/index.ts'), 'utf8')
    expect(preload).toMatch(/role === 'chrome' \? 'chrome' : 'content'/)
  })

  it('never switches background throttling off for a tab, at creation or later', () => {
    // Off means "always visible" to Electron, so a hidden tab's video keeps decoding. Tiles on screen
    // do not need it: they are visible. What the view is built with is in `tab-throttling.test.ts`.
    const browser = join(ROOT, 'src/main/browser')
    for (const file of ['tab-view.ts', 'Tab.ts', 'BrowserWindowController.ts']) {
      expect(readFileSync(join(browser, file), 'utf8'), file).not.toMatch(
        /backgroundThrottling:\s*false|setBackgroundThrottling\(/
      )
    }
  })
})

describe('IPC discipline', () => {
  it('lets only the atomic write helper rename a temporary file into place', async () => {
    /*
      Eight stores each spelled out write-then-rename for themselves, none with an fsync and all with a
      fixed `.tmp` name two processes could share. `atomic-write.ts` is now the one place; a ninth
      copy would bring back exactly what it removed. `MediaDownloader.ts` renames a finished `.part`
      download, which is a transfer, not a store. `stage-restore.ts` moves a staged copy — itself
      written through `atomic-write.ts` — onto its file at the next start: that rename is what lets an
      apply cut short be finished without touching a file twice (U23).
    */
    const allowed = new Set([
      'src/main/data/atomic-write.ts',
      'src/main/media/MediaDownloader.ts',
      'src/main/backup/stage-restore.ts'
    ])
    const renameImport =
      /import\s*\{[^}]*\brename(?:Sync)?\b[^}]*\}\s*from\s*'(?:node:)?fs(?:\/promises)?'/
    const renameMember = /\b(?:fs|fsp|promises)\.rename(?:Sync)?\s*\(/
    const fixedTemp = /\$\{[^}]*\}\.tmp\b/
    const offenders = (await collect('src/main'))
      .filter((file) => !allowed.has(file.relative.split(sep).join('/')))
      .filter(
        (file) =>
          renameImport.test(file.text) || renameMember.test(file.text) || fixedTemp.test(file.text)
      )
      .map((file) => file.relative)
    expect(offenders).toEqual([])
  })

  it('hands every session to the permission arbiter, for requests and checks alike', () => {
    /*
      The arbiter was built, tested and never called: `applySessionHardening` got no
      `requestFromUser`, so every "ask" setting answered with a silent refusal and no dialog ever
      appeared. These pin the wiring at both ends, and pin that the hardening decides only through
      the policy, so the settings and the dialog cannot drift apart again.
    */
    const registry = codeOnly(
      readFileSync(join(ROOT, 'src/main/browser/WindowRegistry.ts'), 'utf8')
    )
    const index = codeOnly(readFileSync(join(ROOT, 'src/main/index.ts'), 'utf8'))
    const hardening = codeOnly(readFileSync(join(ROOT, 'src/main/session/hardening.ts'), 'utf8'))
    expect(registry).toMatch(
      /applySessionHardening\(\{[\s\S]*?requestFromUser:[\s\S]*?this\.#deps\.permissions\.ask\(/
    )
    expect(registry).toMatch(
      /checkPermission:\s*\(check\)\s*=>\s*this\.#deps\.permissions\.check\(check,\s*mode\)/
    )
    expect(index).toMatch(/new WindowRegistry\(\{[\s\S]*?permissions:\s*permissionArbiter/)
    expect(hardening).toMatch(/setPermissionRequestHandler[\s\S]*?ask\(request, webContents\)/)
    expect(hardening).toMatch(/setPermissionCheckHandler[\s\S]*?check\(\{/)
    expect(hardening).not.toMatch(/decidePermission\(|decideMediaPermission\(/)
  })

  it('keeps the refusal nobody answered off the wire', () => {
    // A window closed, a queue full, a dialog displaced: refused once and never remembered. If that
    // value could be sent as an answer, a page-reachable surface could clear a site's decision.
    const answers = readFileSync(join(ROOT, 'src/shared/overlay/permission.ts'), 'utf8')
    const policy = readFileSync(join(ROOT, 'src/main/session/permission-policy.ts'), 'utf8')
    expect(answers).not.toMatch(/unanswered/)
    expect(policy).toMatch(/export const UNANSWERED = 'unanswered'/)
  })

  it('resolves the window of a request from its sender, never from focus', () => {
    /*
      A settings page in a private window once wrote its user rules into the normal profile whenever
      another window had focus. `fromEvent` matched a tab's sender on `hostWebContents`, which only a
      `<webview>` sets and a `WebContentsView` never does, so every internal page fell through to the
      focused window. The decision now lives in `sender-window.ts`; this keeps the registry on it and
      keeps the dead branch and the focus fallback from coming back.
    */
    const registry = codeOnly(
      readFileSync(join(ROOT, 'src/main/browser/WindowRegistry.ts'), 'utf8')
    )
    const raw = readFileSync(join(ROOT, 'src/main/browser/WindowRegistry.ts'), 'utf8')
    expect(raw).toMatch(/from '\.\/sender-window\.js'/)
    expect(registry).toMatch(/resolve\([^)]*\)[^{]*\{[^}]*windowOfSender\(/)
    expect(registry).not.toMatch(/hostWebContents/)
    expect(registry).not.toMatch(/resolve\([^)]*\)[^{]*\{[^}]*focused\(\)/)
  })

  describe('every action the application menu sends has a receiver (KTD6)', () => {
    /*
      Strg+D, "Clear Browsing Data…" and "Delete Everything and Quit" were each an item that emitted
      `shortcut:triggered` to the focused window's chrome, where the renderer's switch had no case for
      them and fell into `default`. Three menu entries that did nothing, with no failure anywhere: the
      emit compiles whatever the action, and the switch accepts any. Computed from the three files, so a
      fourth such item fails here rather than in somebody's hands.
    */
    const read = (path: string): string => withoutComments(readFileSync(join(ROOT, path), 'utf8'))

    function sentBy(menu: string): string[] {
      const sends = /emit\(\s*'shortcut:triggered',\s*\{\s*action:\s*'(\w+)'\s*\}\s*\)/g
      return [...new Set([...menu.matchAll(sends)].map((match) => match[1]!))]
    }

    /** The cases of the renderer's `shortcut:triggered` switch, and the core's `MenuActions` methods. */
    function receivers(app: string, actions: string): Set<string> {
      const start = app.indexOf("subscribe('shortcut:triggered'")
      const handler = start < 0 ? '' : app.slice(start, app.indexOf('\n  }, [', start))
      const cases = [...handler.matchAll(/case '(\w+)':/g)].map((match) => match[1]!)
      const body = /export class MenuActions\b[\s\S]*?\n\}/.exec(actions)?.[0] ?? ''
      const methods = [...body.matchAll(/^ {2}(?:async )?(\w+)\(\): Promise<void>/gm)].map(
        (match) => match[1]!
      )
      return new Set([...cases, ...methods])
    }

    function unreceived(menu: string, app: string, actions: string): string[] {
      const known = receivers(app, actions)
      return sentBy(menu).filter((action) => !known.has(action))
    }

    const menu = read('src/main/menu/appMenu.ts')
    const app = read('src/renderer/src/App.tsx')
    const actions = existsSync(join(ROOT, 'src/main/menu/menu-actions.ts'))
      ? read('src/main/menu/menu-actions.ts')
      : ''

    it('finds a receiver for each of them', () => {
      // Both scans still see what they are aimed at, or an empty list below would prove nothing.
      expect(sentBy(menu).length).toBeGreaterThan(3)
      expect(receivers(app, actions)).toContain('focusAddressBar')
      expect(receivers(app, actions)).toContain('panic')
      expect(unreceived(menu, app, actions)).toEqual([])
    })

    it('fails for an action that nobody receives', () => {
      // What the three were: an item sending an action that no case and no method takes.
      const orphan = `${menu}\nfocused()?.emit('shortcut:triggered', { action: 'nobodyTakesThis' })\n`
      expect(unreceived(orphan, app, actions)).toEqual(['nobodyTakesThis'])
    })

    it('runs the three core actions from the menu handler, not through the focused chrome', () => {
      for (const action of ['addBookmark', 'clearData', 'panic']) {
        expect(sentBy(menu), `${action} is still sent to the chrome`).not.toContain(action)
        expect(menu, `the menu does not call ${action}`).toMatch(
          new RegExp(`deps\\.actions\\.${action}\\(\\)`)
        )
      }
    })
  })

  it('gives every shortcut action a menu item that carries its accelerator', () => {
    /*
      An accelerator only fires if a menu item declares it.

      So a `ShortcutAction` with a binding and no item is a shortcut that compiles, shows up in the settings
      list as if it worked, and does nothing at all — which is exactly what happened to `blockElement` until
      this test was written. Nothing else would catch it: the binding table is complete, the action is
      dispatched in the renderer, and the only missing piece is a line in a menu three files away.

      Some actions are deliberately not menu items and are listed here with the reason. Anything else must
      appear in `appMenu.ts`.
    */
    const menu = readFileSync(join(ROOT, 'src/main/menu/appMenu.ts'), 'utf8')
    const bindings = readFileSync(join(ROOT, 'src/shared/shortcuts/bindings.ts'), 'utf8')
    const block = /export const SHORTCUT_ACTIONS = \[([\s\S]*?)\] as const/.exec(bindings)?.[1]
    expect(block, 'could not find SHORTCUT_ACTIONS').toBeDefined()

    /*
      Actions this scan does not require an item for, each for a stated reason.

      **This list was over-permissive by eight entries** and that is worth recording, because an
      allowlist in a fitness test is the one place where being wrong is invisible: it does not fail, it
      simply stops checking. `nextTab`, `previousTab`, `tileLeft/Right/Up/Down` and `toggleTileMaximized`
      were all listed as "deliberately no menu item" and all four have had one for some time — so the
      test skipped eight actions it could have been guarding. Removing them from here is the whole point
      of the correction: they are now checked.

      What remains is genuinely not found by *this* scan, and the two halves are different problems.
    */
    const withoutMenuItem = new Set([
      /*
        Really unregistered, and deliberately so: as a menu accelerator, `Escape` would be taken from
        every text field and every page that uses it. These need `before-input-event` in the focused
        `webContents`, which is not a menu item and cannot be one.
      */
      'escape',
      'stop',
      /*
        Registered, but through `accel(shortcut)` with a *variable* in the `LAYOUT_IDS` loop — so the
        literal this test searches for is never written. Exempt from the scan, not from the menu: the
        keys fire. Anything moved into that loop has to be added here for the same reason, which is why
        the reason is written down rather than the entries just being listed.
      */
      'splitLayout1',
      'splitLayout2',
      'splitLayout3',
      'splitLayout4'
    ])

    /*
      `lastTab` used to sit in that set as a genuine gap. It is wired now — `appMenu.ts` resolves it as
      the literal `accel('lastTab')` precisely so this scan finds it, rather than through the loop that
      registers the eight positional keys. Those eight are still invisible to every test here, because
      `TAB_BY_INDEX_ACCELERATORS` holds accelerators and not `ShortcutAction`s; the collision test in
      `tests/tab-position-accelerators.test.ts` is what covers them.
    */

    const actions = (block?.match(/'([a-zA-Z0-9]+)'/g) ?? []).map((quoted) => quoted.slice(1, -1))
    expect(actions.length).toBeGreaterThan(20)
    for (const action of actions) {
      if (withoutMenuItem.has(action)) continue
      expect(menu, `${action} has a shortcut but no menu item to fire it`).toContain(
        `accel('${action}')`
      )
    }
  })

  it('opens the tab search from a Window menu item every platform has, and the chrome takes it (U22)', () => {
    /*
      The two general scans above would each pass with the tab search half-wired: one finds the
      `accel('searchTabs')` anywhere in the file, the other finds a receiver for whatever is emitted.
      This holds the one route end to end — the item sits in the Window menu, which is pushed on every
      platform, it sends the action to the focused chrome, and the chrome's switch opens the panel —
      because a key that works on a Mac only would pass both of them.
    */
    const menu = withoutComments(readFileSync(join(ROOT, 'src/main/menu/appMenu.ts'), 'utf8'))
    const windowMenu =
      /const windowMenu: MenuItemConstructorOptions = \{[\s\S]*?\n {2}\}/.exec(menu)?.[0] ?? ''
    expect(windowMenu).toContain("accel('searchTabs')")
    expect(windowMenu).toMatch(
      /emit\(\s*'shortcut:triggered',\s*\{\s*action:\s*'searchTabs'\s*\}\s*\)/
    )
    expect(menu).toMatch(/\n {2}template\.push\(windowMenu\)/)

    const app = withoutComments(readFileSync(join(ROOT, 'src/renderer/src/App.tsx'), 'utf8'))
    const start = app.indexOf("subscribe('shortcut:triggered'")
    const handler = start < 0 ? '' : app.slice(start, app.indexOf('\n  }, [', start))
    expect(handler).toMatch(/case 'searchTabs':\s*setPanel\('tabSearch'\)/)
  })

  /** Narrows a name scraped out of the menu source to the union the binding table is keyed by. */
  const isShortcutAction = (name: string): name is ShortcutAction =>
    (SHORTCUT_ACTIONS as readonly string[]).includes(name)

  it('shows no key on a control for an action nothing registers', async () => {
    /*
      `docs/STATUS.md` asked for the mirror image of this rule, and the mirror image is not true.

      The request was "no button carrying a shortcut may name an action from a list of dead keys", and the
      list it meant is `withoutMenuItem` above. That is not a list of dead keys, and its own comments say
      so: `escape` and `stop` fire through `before-input-event` in `page-keys.ts`, and `splitLayout1`–`4`
      are registered by the `LAYOUT_IDS` loop in `appMenu.ts` through a *variable*, which is the only
      reason the literal scan above cannot see them. All twelve keys work. Written as asked, this test
      would have gone red on its first run against `LayoutMenuSurface.tsx` — which names those four keys
      deliberately, and `tests/components/layout-menu-keys.test.tsx` exists to hold that menu as the one
      place they are shown — and the repair would have been an exception carved out for behaviour that was
      never wrong.

      The inverse is the property worth having, because its violation is a lie told to the user: a tooltip
      naming a key that does nothing. They press it, nothing happens, and nothing distinguishes a dead
      shortcut from a slow browser.

      **The registered set is computed, and that is the whole design.** `withoutMenuItem` is why. It named
      fourteen actions as deliberately unregistered, eight of which had menu items all along, so for eight
      actions the test above asked nothing at all — and an allowlist that is wrong does not fail, it stops
      looking, while the green tick goes on meaning what it used to mean. So each of the three mechanisms
      that can register a key is read out of the source, and read in a form that *stops yielding* when the
      mechanism goes: the `accel('…')` literals, the values of `LAYOUT_SHORTCUTS` while the loop that
      consumes them is still written, and the actions `PageKeyAction` names while something still
      subscribes to the event that reaches it.
    */

    /** The quoted values of an exported table in `src/shared`, narrowed to the actions among them. */
    const shared = await collect('src/shared')
    const tableActions = (name: string): ShortcutAction[] => {
      const declaration = new RegExp(`export const ${name}[^=]*=\\s*\\{([\\s\\S]*?)\\n\\}`)
      for (const file of shared) {
        const body = declaration.exec(withoutComments(file.text))?.[1]
        if (body === undefined) continue
        return [...body.matchAll(/'([A-Za-z0-9]+)'/g)]
          .map((match) => match[1] ?? '')
          .filter(isShortcutAction)
      }
      return []
    }

    // 1. A literal `accel('…')` anywhere in the menus. The directory rather than `appMenu.ts`, because the
    //    item templates already live in their own modules and a menu built in one of them registers just
    //    as well.
    const menus = (await collect('src/main/menu'))
      .map((file) => withoutComments(file.text))
      .join('\n')
    const registered = new Set<string>(
      [...menus.matchAll(/accel\('([A-Za-z0-9]+)'\)/g)].map((match) => match[1] ?? '')
    )

    // 2. The `LAYOUT_IDS` loop, which writes `accel(shortcut)` with whatever `LAYOUT_SHORTCUTS` holds. The
    //    table is read rather than its four current values written down — and only while the loop is still
    //    there to turn it into accelerators, so deleting the loop takes the four out of the set.
    const layoutActions = tableActions('LAYOUT_SHORTCUTS')
    expect(
      layoutActions.length,
      'LAYOUT_SHORTCUTS no longer reads as a table of actions'
    ).toBeGreaterThan(0)
    const appMenu = withoutComments(readFileSync(join(ROOT, 'src/main/menu/appMenu.ts'), 'utf8'))
    if (/LAYOUT_SHORTCUTS\[[\s\S]{0,400}?accel\(shortcut\)/.test(appMenu)) {
      for (const action of layoutActions) registered.add(action)
    }

    // 3. `before-input-event` on the focused view, which is how the two actions that must *not* claim a key
    //    globally are reached. Their names come out of `PageKeyAction` — the union of everything that path
    //    can do — rather than from a pair of literals here, and they count only while the subscription and
    //    the call that resolves it both exist.
    const pageKeys = withoutComments(
      readFileSync(join(ROOT, 'src/main/browser/page-keys.ts'), 'utf8')
    )
    const pageKeyActions = [
      ...(/export type PageKeyAction =([^\n]*)/.exec(pageKeys)?.[1] ?? '').matchAll(/'([a-z-]+)'/g)
    ]
      .flatMap((match) => (match[1] ?? '').split('-'))
      .filter(isShortcutAction)
    expect(
      pageKeyActions.length,
      'PageKeyAction names no shortcut action any more'
    ).toBeGreaterThan(1)

    const wiring = (await collect('src/main/browser'))
      // Its own declarations would otherwise stand in for a caller, and a mechanism nobody calls is
      // exactly what this half is meant to notice.
      .filter((file) => file.relative !== 'src/main/browser/page-keys.ts')
      .map((file) => withoutComments(file.text))
    /*
      Both halves of the tab route, and the first is asked of one file at a time on purpose.
      `OverlayLayer` subscribes to `before-input-event` too, for the master password — a different
      mechanism reaching a different place. Asked of the concatenation, its subscription would keep this
      answering "wired" after the tab's had gone.
    */
    const subscribed =
      wiring.some(
        (text) => /on\(\s*'before-input-event'/.test(text) && text.includes('pageKeystrokeOf(')
      ) && wiring.some((text) => text.includes('pageKeyAction('))
    if (subscribed) for (const action of pageKeyActions) registered.add(action)

    /*
      What the renderer *claims*, taken from the same two helpers every control goes through:
      `titleWithShortcut(label, action)` and `shortcutKey(platform, action, overrides)`. The action is the
      second argument of both.
    */
    const calls = /\b(?:titleWithShortcut|shortcutKey)\s*\(((?:[^()]|\([^()]*\))*)\)/g

    /** Splits an argument list on the commas that are not inside a nested call. */
    const topLevelArgs = (inner: string): string[] => {
      const args: string[] = []
      let depth = 0
      let current = ''
      for (const character of inner) {
        if ('([{'.includes(character)) depth += 1
        if (')]}'.includes(character)) depth -= 1
        if (character === ',' && depth === 0) {
          args.push(current.trim())
          current = ''
          continue
        }
        current += character
      }
      args.push(current.trim())
      return args
    }

    /*
      A non-literal action argument, resolved to every action it can hold.

      **This is the case that matters.** A scanner matching only `'back'` would walk straight past
      `shortcutKey(platform, action, overrides)` in `LayoutMenuSurface.tsx` and report nothing — the same
      blindness, in the same subject matter, that hid eight actions from the scan above. Silently skipping
      an argument it cannot read is the one thing this must not do, so an identifier is resolved by
      following its assignment to a shared table and reading that table's values, and anything else is
      reported rather than dropped.
    */
    const resolveArgument = (code: string, argument: string): ShortcutAction[] => {
      if (!/^[A-Za-z_$][\w$]*$/.test(argument)) return []
      const assignment = new RegExp(
        `(?:const|let)\\s+${argument}\\s*(?::[^=\\n]*)?=\\s*([^\\n]+)`
      ).exec(code)?.[1]
      const table = /^([A-Z][A-Z0-9_]*)\s*\[/.exec(assignment?.trim() ?? '')?.[1]
      return table === undefined ? [] : tableActions(table)
    }

    const advertised = new Map<string, string[]>()
    const unresolved: string[] = []
    let callSites = 0
    let fromVariables = 0

    for (const file of await collect('src/renderer')) {
      const code = withoutComments(file.text)
      for (const call of code.matchAll(calls)) {
        callSites += 1
        const argument = topLevelArgs(call[1] ?? '')[1] ?? ''
        const note = (action: string): void => {
          advertised.set(action, [...(advertised.get(action) ?? []), file.relative])
        }

        const literal = /^'([A-Za-z0-9]+)'$/.exec(argument)?.[1]
        if (literal !== undefined) {
          note(literal)
          continue
        }
        const resolved = resolveArgument(code, argument)
        if (resolved.length === 0) {
          unresolved.push(`${file.relative}: ${argument}`)
          continue
        }
        fromVariables += 1
        for (const action of resolved) note(action)
      }
    }

    expect(
      unresolved,
      'an action argument this scan cannot read is an action it is not checking; teach it, do not skip it'
    ).toEqual([])
    // Floors, so none of this can pass by matching nothing — the failure the whole test is about.
    expect(callSites, 'no control in the renderer advertises a shortcut any more').toBeGreaterThan(
      6
    )
    expect(
      fromVariables,
      'no non-literal argument resolved; the blind spot is back'
    ).toBeGreaterThan(0)
    expect(advertised.size, 'the advertised set collapsed').toBeGreaterThan(8)
    expect(
      registered.size,
      'the registered set collapsed, which would pass everything'
    ).toBeGreaterThan(20)

    for (const [action, where] of advertised) {
      expect(
        registered.has(action),
        `${where.join(', ')} shows a key for ${action}, and nothing registers one`
      ).toBe(true)
    }
  })

  it('has something read every setting it offers', async () => {
    /*
      A setting nobody reads is a promise in a switch. The user turns it on, the store writes it down, the
      screen draws it in its new position — and nothing anywhere changes, for ever, with no way for them to
      find out.

      This is not hypothetical here. `advanced.autoUpdate` sat in the table with no reader, and its *name*
      claimed the opposite of what the browser did. Eight more were found the same way, and one of them is
      serious enough to be the reason this test exists: `network.killSwitch` defaults to **true** and its
      own comment states the specification's promise — no traffic at all if the tunnel drops. Nothing
      implements it. A privacy browser shipping a kill switch that is a boolean in a file is worse than one
      that does not offer the switch.

      A key is "read" if its literal appears anywhere in `src/` outside the definition table. That is a low
      bar on purpose — the alternative is tracing data flow, and this test is meant to catch total absence,
      which is the failure that actually happens.

      The allowlist below is a debt list, and it may only shrink. Each entry has to say what is missing,
      because "listed here" must not become a place to park a feature quietly.
    */
    const definitions = readFileSync(join(ROOT, 'src/shared/settings/definitions.ts'), 'utf8')
    const keys = [...definitions.matchAll(/^\s*'([a-zA-Z]+\.[a-zA-Z]+)':\s*def\(/gm)].map(
      (match) => match[1] ?? ''
    )
    expect(keys.length, 'the settings table stopped matching this scan').toBeGreaterThan(40)

    /** Declared, not yet honoured. Each line is a bug with a name. */
    const notYetRead = new Map([
      ['privacy.malwareProtection', 'no reputation check exists'],
      ['advanced.spellcheckLanguages', 'the session’s spellchecker is never told'],
      /*
        Six more, found by this test rather than by review.

        `appearance.theme` was the seventh and the one a user noticed soonest — the browser followed the
        operating system through `prefers-color-scheme` and the setting was never consulted, so choosing
        "light" did nothing. It is wired now: the tokens carry both palettes and the chrome writes the
        chosen one onto the document element. This test is what says so; the entry leaves the list.
      */
      ['appearance.tabBarPosition', 'the strip is always drawn in one place'],
      ['search.remoteSuggestions', 'no suggestion is ever fetched, so the switch guards nothing'],
      ['privacy.partitionStatePerSite', 'one partition per browsing mode, never per site']
    ])

    const sources = (await collect('src')).filter(
      (file) => file.relative !== 'src/shared/settings/definitions.ts'
    )
    const unread: string[] = []
    for (const key of keys) {
      if (sources.some((file) => file.text.includes(`'${key}'`))) continue
      if (notYetRead.has(key)) continue
      unread.push(key)
    }

    expect(unread, 'nothing in src reads these settings, so switching them does nothing').toEqual(
      []
    )

    // The debt list may only shrink: a key that has since gained a reader must leave it, or the list
    // stops describing anything.
    const stale = [...notYetRead.keys()].filter((key) =>
      sources.some((file) => file.text.includes(`'${key}'`))
    )
    expect(stale, 'these settings are read now and should leave the debt list').toEqual([])
  })

  it('starts every installer it has', async () => {
    /*
      The test that would have caught `installAutofill()`.

      Autofill was built, tested and complete, and `installAutofill()` was never called — so the feature
      did not run at all, and nothing failed. An `install*` function is the shape that has this problem:
      it is the whole wiring of a feature, it is called exactly once, and its absence looks like nothing.

      Matched against `codeOnly`, so a docblock that mentions the name does not stand in for calling it.

      Searched across the whole core rather than only `src/main/index.ts`, which was this test's first and
      wrong shape: `installRequestPipeline` is called from `WindowRegistry`, where the session it installs
      into lives, and that is the right place for it. What is being asserted is that an installer is called
      *somewhere*, because the failure being caught is one that was called nowhere.
    */
    const core = await collect('src/main')
    const callers = core.map((file) => ({ relative: file.relative, code: codeOnly(file.text) }))

    for (const file of core) {
      const [, name] = /export function (install\w+)/.exec(file.text) ?? []
      if (name === undefined) continue
      const called = callers.some(
        (caller) => caller.relative !== file.relative && caller.code.includes(`${name}(`)
      )
      expect(called, `${name} is exported and never called, so its feature does not run`).toBe(true)
    }
  })

  it('gives no page but settings an update command', async () => {
    /*
      ## What this rule was, and why it was right

      Until the settings page grew a "check for updates now" button, this test asserted that **no**
      channel in the contract matched `/^updates?:/` at all. The update check had no IPC channel, the
      only two callers were a timer and a Help-menu item, and that absence was the property that kept a
      page from being able to make this browser talk to GitHub. Its comment named this very request as
      the pressure it expected — "a settings page wanting a 'check now' button" — and gave the cost as
      "any page in any tab can then make the browser talk to GitHub on demand".

      The user asked for the button. The rule is therefore **narrowed, not dropped**, and it is worth
      being exact about what has changed since it was written, because two things have and the third
      has not.

      Changed:

        1. **Channels are granted per internal page** (`INTERNAL_PAGE_INVOKE_CHANNELS`), not to internal
           pages as a class. "Any page in any tab" is no longer what declaring a channel means — this
           one sits on a single row of that table, and `decideAccess` in `ipc/sender-policy.ts` refuses
           web content outright and re-checks the grant in the core from the sending frame's own URL,
           rather than trusting the preload's copy of it.
        2. **A navigation lock** (`browser/navigation-policy.ts`, added this round) refuses a navigation
           to an internal address that the core did not start. That closes the route the old comment's
           "any page in any tab" actually rested on: a visited site assigning `location.href =
           'tessera://settings'` to *become* a document the privilege table allows.

      Not changed: the worry underneath. A channel reachable from more than the settings page would
      still let something else make this browser talk to GitHub on demand, and neither of those two
      changes would stop it — they bound *who can become the settings page*, not who the channel is
      granted to. So the invariant is the narrowest surviving form of the old one:

        **no internal page other than `settings` may reach the update check.**

      Two assertions, because either one alone can be walked around. The first derives the channel from
      the *wiring* — whatever name `handlers.ts` connects to the on-demand check is the update command,
      whatever it is called — so renaming it out of the `updates:` namespace makes this test fail rather
      than pass on an empty set. The second sweeps the namespace, so a second update channel added later
      inherits the rule instead of arriving unguarded.
    */
    /*
      The whole directory, not `handlers.ts` alone — and this test found that out the hard way, which
      is the argument for it.

      It read one file, and the handler then moved to `ipc/update-handlers.ts` (that file was over the
      per-file line bar and the registrars split by area, as `media-handlers.ts` and
      `download-handlers.ts` already had). The test went red rather than quietly passing over a file
      that no longer contains the thing it is about — the right failure, but only by luck of it being
      the *first* assertion. Scanning every registrar means a future split moves the code without
      moving the guard.
    */
    const registrars = (await collect('src/main/ipc'))
      .map((file) => withoutComments(file.text))
      .join('\n')
    /*
      One registration at a time, rather than "a channel name within N characters of the call".

      That first shape matched `handle('settings:resetAll', …)` — four registrations earlier and well
      inside any window wide enough to be useful — and then asserted a rule about the wrong channel,
      which is the failure mode a scanning test has to be built against. Each match here ends where
      the next `handle(` begins, so the name and the body belong to each other.
    */
    const wired = [...registrars.matchAll(/handle\(\s*'([^']+)'([\s\S]*?)(?=handle\(|$)/g)].find(
      (registration) => (registration[2] ?? '').includes('checkForUpdates()')
    )?.[1]
    expect(wired, 'nothing wires a channel to the on-demand update check any more').toBeDefined()

    const grantedThat = INTERNAL_PAGES.filter((page) => mayInternalPageInvoke(page, wired ?? ''))
    expect(grantedThat, 'the update check is reachable from a page that is not settings').toEqual([
      'settings'
    ])

    /*
      And the check it runs is the announcing one.

      `checkAutomatically()` consults `updates.checkAutomaticallyOnGithub` and returns
      `{ kind: 'not-checked' }` when it is off, so a handler wired to it would give somebody who had
      switched the timer off a button that did nothing at all and said nothing about it. The two
      methods are one word apart in the same class.
    */
    const entry = withoutComments(readFileSync(join(ROOT, 'src/main/index.ts'), 'utf8'))
    expect(entry, 'the button runs a check that can refuse itself').toMatch(/checkOnDemand\(\)/)

    const updateChannels = INVOKE_CHANNELS.filter((channel) => /^updates?:/.test(channel))
    expect(updateChannels, 'the wired channel left the namespace this rule sweeps').toContain(wired)

    for (const channel of updateChannels) {
      for (const page of INTERNAL_PAGES) {
        if (page === 'settings') continue
        expect(
          mayInternalPageInvoke(page, channel),
          `${page} may ${channel}, so it can make the browser talk to GitHub`
        ).toBe(false)
      }
    }
  })

  it('keeps macOS in-place updates off while the workflow builds unsigned', () => {
    /*
      Two halves of one decision, four hundred lines and two file formats apart. Squirrel.Mac refuses to
      replace an unsigned application, so offering a mac user a download that cannot install is worse than
      sending them to the release page.

      Coupled in the direction that hurts: if the workflow still disables signing, the source must still
      say so. The reverse is deliberately not asserted — obtaining a certificate and flipping the row is a
      change somebody makes on purpose, and this test must not be the thing that blocks it.
    */
    const workflow = workflowCode('release.yml')
    if (!workflow.includes('--config.mac.identity=null')) return

    expect(inPlaceUpdatesInSource().darwin, 'the workflow builds mac unsigned').toBe(false)
  })

  it('makes the Windows updater verify the signature the moment the publish job signs', () => {
    /*
      Windows installs in place while unsigned, by the user's decision (see the `win32` row of
      `IN_PLACE_UPDATES`), and this test does not second-guess it. What it holds is the other half of
      that decision: the exception ends the day a certificate arrives, not the day somebody remembers.

      A certificate in the workflow is not yet a checked update. `NsisUpdater` compares the downloaded
      installer's Authenticode signature against `publisherName` from `app-update.yml`, and when that
      value is absent it skips the check and installs — a signed release and an unsigned impostor then
      look the same to it. So once the publish job is handed `CSC_LINK` or `WIN_CSC_LINK`, an in-place
      Windows row requires `win.publisherName` in `electron-builder.yml`, where the updater's copy is
      generated from. A signing route through Azure Trusted Signing or SignPath would arrive under
      other names, and belongs in this pattern the day it is set up.
    */
    const publish = workflowJobs(workflowCode('release.yml')).get('publish')
    expect(publish, 'release.yml has no publish job').toBeDefined()
    if (!/\b(?:WIN_)?CSC_LINK\b/.test(publish ?? '')) return
    if (!inPlaceUpdatesInSource().win32) return

    const config = readFileSync(join(ROOT, 'electron-builder.yml'), 'utf8')
      .split('\n')
      .filter((line) => !/^\s*#/.test(line))
      .join('\n')
    const win = /^win:\s*$([\s\S]*?)^\S/m.exec(config)?.[1] ?? ''
    expect(win, 'Windows is signed, and the updater is not told whose signature to expect').toMatch(
      /^ {2}publisherName:\s*\S/m
    )
  })

  it('decides the update route in the service, not in the adapter', () => {
    /*
      The two tests above read `IN_PLACE_UPDATES`, and that is only the truth if nothing overrides it.
      `UpdateServiceOptions.inPlaceUpdates` exists for tests; `install-updates.ts` passing it would put
      a second table beside the one the fitness functions check, and neither would say so.
    */
    const adapter = withoutComments(
      readFileSync(join(ROOT, 'src/main/updates/install-updates.ts'), 'utf8')
    )
    expect(adapter, 'the adapter overrides the in-place table').not.toMatch(/inPlaceUpdates/)
  })

  it('leaves no shape assertion pointing in only one direction', async () => {
    /*
      A wire schema and the interface it validates live in separate modules on purpose — the page is a
      renderer and an architecture test keeps zod out of its bundle — so nothing but an assertion holds
      the two together. `SameShape<A, B>` is the good form: one expression, bidirectional by
      construction, impossible to half-write.

      The older form is a *pair* of assignments, one per direction, and that is the hazard this catches.
      Delete or forget one line and the remaining one still compiles, still looks like a guarantee, and
      checks half of what it claims. Which half matters: a schema that grew a field the interface lacks
      passes validation and arrives at the page as `unknown`; the reverse silently drops a column. The
      codebase has had both.

      So every `const _x: A = null as unknown as B` between two of *our* types must have its mirror.
      Reported as the missing line, because that is the fix.

      **One-directional is right for a different job, and the test would be wrong to forbid it.** Where
      the wider side is an Electron type — `DownloadItemLike = null as unknown as DownloadItem` — the
      assertion says "the real object satisfies the narrow view we wrote", and the reverse is deliberately
      false: our interface names the four fields we use out of forty. Demanding the mirror there would
      force either a fake-complete interface or the deletion of a real guarantee. So a right-hand side
      imported from `electron` is excluded, and the exclusion is drawn from that file's own imports rather
      than from a list of names, so it cannot go stale.
    */
    const pattern = /const\s+_\w+:\s*([\w.<>[\] ]+?)\s*=\s*null as unknown as\s*([\w.<>[\] ]+)/g
    const missing: string[] = []

    for (const file of await collect('src')) {
      const fromElectron = new Set(
        (/import\s+(?:type\s+)?\{([^}]*)\}\s+from\s+'electron'/.exec(file.text)?.[1] ?? '')
          .split(',')
          .map((name) => name.replace(/^\s*type\s+/, '').trim())
          .filter((name) => name !== '')
      )

      const pairs = new Set<string>()
      for (const match of file.text.matchAll(pattern)) {
        const [, left, right] = match
        if (left === undefined || right === undefined) continue
        pairs.add(`${left.trim()}→${right.trim()}`)
      }
      for (const pair of pairs) {
        const [left, right] = pair.split('→')
        if (left === right) continue
        // A narrowing of a third-party type, not a mirror of one of ours.
        if (right !== undefined && fromElectron.has(right)) continue
        if (pairs.has(`${right ?? ''}→${left ?? ''}`)) continue
        missing.push(
          `${file.relative}: nothing asserts ${right ?? ''} is assignable to ${left ?? ''}`
        )
      }
    }

    expect(missing, 'a one-directional shape assertion checks half of what it claims').toEqual([])
  })

  it('lets nothing but the password prompt listen to master-password keystrokes', async () => {
    /*
      `passwords/overlay-keys.ts` is a module-level registry of listeners that receive the **characters
      of a master password**, one at a time, before anything else in the browser sees them. Its own
      docblock says "an architecture test holds that line" and names the subscriber. There was no such
      test: the narrowness the whole design rests on was a sentence.

      Asserted against what is actually true rather than against that sentence, which is slightly wrong.
      The subscriber is `ipc/password-handlers.ts`, which forwards to `MasterPasswordPrompt` — so the
      list below has two entries and not one. Correcting the claim rather than the code, because the
      arrangement is right: the handler is where the prompt is already assembled.

      What must fail here: any new listener anywhere else. A logger, a telemetry hook, a "remember what
      the user typed" convenience — each of them a one-line subscription, and each of them a plaintext
      master password somewhere it must never be.
    */
    const allowed = new Set([
      'src/main/ipc/password-handlers.ts',
      'src/main/passwords/overlay-keys.ts'
    ])

    for (const file of await collect('src')) {
      if (allowed.has(file.relative)) continue
      // Comments stripped, string literals kept: this is about a call, and the modules that explain
      // the rule name the function in prose.
      expect(
        codeOnly(file.text),
        `${file.relative} subscribes to master-password keystrokes`
      ).not.toMatch(/\bonOverlayKey\s*\(/)
    }
  })

  it('names no remote debugging switch and opens no debugger socket', () => {
    /*
      The reason this rule exists is not tidiness. Driving the browser over the DevTools Protocol —
      spawn it with an open debugging port, find each renderer over `http://127.0.0.1:<port>/json`,
      speak to it over a WebSocket — is the standard way cookies and saved passwords are stolen out of
      a browser, so endpoint protection flags the *shape* and not the intent. It did: a smoke run
      alerted the user's IT department, and the harness was rebuilt to drive the app from inside its own
      main process instead.

      A re-introduction will not arrive as a decision. It arrives as a convenience — "just to debug this
      one thing" — in a script nobody reviews twice, so the ban belongs somewhere that fails.

      Matched on the *switch spelling* rather than on the words "debugging port", deliberately: the
      comments that explain the ban would otherwise trip it, and a test that has to be worded around is
      a test somebody eventually deletes.

      Which is also why the pattern is assembled from fragments instead of written as one literal. Written
      out, this file contains the very strings it forbids and fails on itself — and the tempting repair is
      to exempt the scanner from its own rule, which would leave the whole `tests/` directory unguarded.
      Split, the file is honestly clean and nothing needs exempting.
    */
    const forbidden = new RegExp(
      [
        ['--remote', '-debugging'],
        ['--insp', 'ect\\b'],
        ['webSocket', 'DebuggerUrl'],
        ['devtools', '/page/'],
        ['new Web', 'Socket\\(']
      ]
        .map((halves) => halves.join(''))
        .join('|')
    )
    const offenders: string[] = []

    for (const directory of ['src', 'scripts', 'tests']) {
      for (const file of filesUnder(join(ROOT, directory))) {
        if (!/\.(ts|tsx|mjs|js)$/.test(file)) continue
        if (forbidden.test(readFileSync(file, 'utf8'))) offenders.push(relative(ROOT, file))
      }
    }

    expect(
      offenders,
      'the CDP harness is back; see this test for why that alerts somebody'
    ).toEqual([])
  })

  it('keeps the application from statically importing its own checks', () => {
    /*
      Two things at once, and the size metric catches neither.

      The checks are two thousand lines of assertions. Reached by a static import they would land in
      `out/main/index.js` and be parsed at every launch by every user — and the main-process budget is
      already over. A refactor turning the runtime `import()` into a static one is invisible until the
      number creeps up months later.

      And the loader must stay behind the switch, which must stay behind `app.isPackaged`. A shipped
      browser that can be told on the command line to load and execute an arbitrary module from disk is
      not a development convenience, it is a code-execution route with a friendly name. The unit test for
      `readCheckModule` proves the function refuses when told it is packaged; only this proves the caller
      asks the question.
    */
    const entry = readFileSync(join(ROOT, 'src/main/index.ts'), 'utf8')

    for (const specifier of importsOf(entry)) {
      expect(specifier, 'the checks would be bundled into every launch').not.toMatch(/scripts\//)
    }
    expect(entry, 'the check module must be loaded at runtime, not linked in').toMatch(
      /await import\(/
    )
    expect(entry, 'nothing proves the packaged build refuses the switch').toMatch(
      /readCheckModule\(\s*process\.argv,\s*\{\s*packaged:\s*app\.isPackaged\s*\}\s*\)/
    )
  })

  it('has every entry of the mutation allowlist match at least one file', () => {
    /*
      `mutate` in `stryker.config.json` is an allowlist, and its own comment says why that is dangerous:
      "an omission is invisible, because the overall score stays healthy while saying nothing about the
      code that was left out." The same comment warns about "a glob that matches nothing" — and nothing
      checked for one.

      So a module that is renamed or moved silently stops being mutated. The score does not drop; it
      simply stops covering that file, and the number keeps looking like an answer. This is the one
      failure the allowlist cannot survive, so it is the one thing asserted about it.
    */
    const config: unknown = JSON.parse(readFileSync(join(ROOT, 'stryker.config.json'), 'utf8'))
    const entries = (config as { mutate?: unknown }).mutate
    expect(Array.isArray(entries), 'stryker.config.json has no mutate array').toBe(true)
    if (!Array.isArray(entries)) return

    const patterns = entries.filter(
      (entry): entry is string => typeof entry === 'string' && !entry.startsWith('!')
    )
    // Guards against a future config shape that leaves this test asserting nothing.
    expect(patterns.length).toBeGreaterThan(30)

    for (const pattern of patterns) {
      expect(matchesSomething(pattern), `${pattern} in mutate matches no file`).toBe(true)
    }
  })

  it('mutates every menu item template, which is where two of them scored worst', () => {
    /*
      The `*-items.ts` modules are pure templates precisely so they can be mutation-tested, and two of
      them scored 52.6 % and 59.7 % on their first run — the tests asserted which items appeared and
      never clicked one, so every boundary mutant survived. A new one left out of the allowlist would
      repeat that with no number anywhere to show it.
    */
    const config: unknown = JSON.parse(readFileSync(join(ROOT, 'stryker.config.json'), 'utf8'))
    const listed = new Set((config as { mutate?: string[] }).mutate ?? [])
    const menuDirectory = join(ROOT, 'src/main/menu')

    for (const name of readdirSync(menuDirectory)) {
      // `-accelerators.ts` as well as `-items.ts`: both families are pure menu templates, and the
      // second one arrived after this test and would not have been required by it.
      if (!name.endsWith('-items.ts') && !name.endsWith('-accelerators.ts')) continue
      expect(listed, `src/main/menu/${name} is not in the mutation allowlist`).toContain(
        `src/main/menu/${name}`
      )
    }
  })

  it('puts no accelerator inside a menu only one platform receives', () => {
    /*
      `Control+Tab` and `Control+Shift+Tab` were registered by exactly one thing: two items in
      `windowMenu`, which was pushed under `if (isMac)`. So on Windows and Linux those keys did nothing
      at all, while the settings screen listed them and the renderer sat waiting for an action that was
      never sent — the rule stated at the top of `appMenu.ts` ("no feature reachable on one platform
      only", spec 10) broken by the file that states it.

      Scanned rather than executed, and narrowly: building the menu needs an Electron process. So this
      catches the shape the defect actually had — a whole submenu behind a platform test — and not the
      general case of one item behind one. Worth having anyway: the general case is visible in review
      because the condition sits next to the accelerator, and this one was four hundred lines away.
    */
    const menu = readFileSync(join(ROOT, 'src/main/menu/appMenu.ts'), 'utf8')
    const conditionalPushes = [
      ...menu.matchAll(/if\s*\(\s*isMac\s*\)\s*template\.push\(([^)]*)\)/g)
    ]

    for (const push of conditionalPushes) {
      const names = (push[1] ?? '').split(',').map((name) => name.trim())
      for (const name of names) {
        if (name === '') continue
        const declaration = new RegExp(
          `const ${name}: MenuItemConstructorOptions = \\{[\\s\\S]*?\\n  \\}`
        ).exec(menu)
        expect(
          declaration?.[0] ?? '',
          `${name} is pushed on macOS only, so any accelerator in it is dead elsewhere`
        ).not.toMatch(/accel\(/)
      }
    }
  })

  it('registers the alternative accelerators as well as the primary one', () => {
    /*
      `accel()` returns element zero. Every action with a second key therefore had that key listed in
      the settings screen and registered nowhere — `Alt+D`, `F6`, `F3`, `Control+PageDown`, the keypad
      zoom keys, and on macOS the `F11` that people arrive with from Windows.

      The test above cannot see this: an action with two keys passes it while half of them are dead.
      What is asserted here is that the one mechanism which fixes it is actually applied to the
      template, because it is one call and its absence is invisible.
    */
    const menu = readFileSync(join(ROOT, 'src/main/menu/appMenu.ts'), 'utf8')
    expect(menu, 'the built menu declares only each action’s first key').toMatch(
      /withAlternativeAccelerators\(\s*template,/
    )
  })

  it('gives no checkbox menu item an action with a second key', () => {
    /*
      The one shape `withAlternativeAccelerators` refuses to clone, asserted where the refusal can be
      noticed. A checkbox item's handler reads `item.checked`, and a hidden clone has its own — so a
      cloned "show the bookmarks bar" would be a key that always writes the same value instead of
      toggling. Rather than clone it wrongly or silently skip it, the combination is held not to exist.
    */
    const menu = readFileSync(join(ROOT, 'src/main/menu/appMenu.ts'), 'utf8')
    const checkboxActions = new Set<string>()
    for (const block of menu.matchAll(/\{[^{}]*type:\s*'(?:checkbox|radio)'[^{}]*\}/g)) {
      const [, action] = /accel\('([a-zA-Z0-9]+)'\)/.exec(block[0]) ?? []
      if (action !== undefined) checkboxActions.add(action)
    }
    // The bookmarks bar at least, or the regex above has stopped matching what it is aimed at.
    expect(checkboxActions.size).toBeGreaterThan(0)

    for (const action of checkboxActions) {
      if (!isShortcutAction(action)) throw new Error(`${action} is not a shortcut action`)
      for (const platform of platformSchema.options) {
        expect(
          DEFAULT_BINDINGS[platform][action],
          `${action} is a checkbox item, so its second key on ${platform} would not toggle`
        ).toHaveLength(1)
      }
    }
  })

  it('registers each contract channel exactly once', async () => {
    /*
      Read across the whole `ipc` directory, not just `handlers.ts`.

      Registration used to live in one file, and this test read that one file. It now spreads across
      per-area modules — `permission-handlers.ts`, `media-handlers.ts` — because two of the areas are
      wiring whose shape is the interesting part and needed a seam to be testable against a fake `handle`.
      The moment that happened, a test scanning one file reported a channel as unregistered when it was
      registered perfectly well next door. Concatenating the directory keeps the invariant — exactly one
      handler per channel — without caring where it is written.
    */
    const sources = (await collect('src/main/ipc')).map((file) => file.text).join('\n')
    for (const channel of INVOKE_CHANNELS) {
      const occurrences = [...sources.matchAll(new RegExp(`handle\\('${channel}'`, 'g'))].length
      expect(occurrences, `handler for ${channel}`).toBe(1)
    }
  })

  it('gives every internal page a strict subset of the contract', () => {
    for (const page of INTERNAL_PAGES) {
      const granted = INTERNAL_PAGE_INVOKE_CHANNELS[page] as readonly string[]
      for (const channel of granted) {
        expect(INVOKE_CHANNELS as readonly string[], `${page}: ${channel}`).toContain(channel)
      }
      expect(granted.length, `${page} may call nothing`).toBeGreaterThan(0)
      expect(granted.length, `${page} may call everything`).toBeLessThan(INVOKE_CHANNELS.length)
      // Nothing can render its own text without this one.
      expect(granted, page).toContain('i18n:getCatalog')
    }
  })

  it('keeps the operations that steer the browser away from every internal page', () => {
    /*
      These are the ones a page reached from a link must never have, whatever page it is: closing
      tabs or windows, rearranging the split, drawing on the overlay layer, opening devtools.

      Asked of the union rather than page by page, because the answer has to be "no" for all of
      them — and the union is the only thing that cannot be satisfied by one page happening to
      lack a channel that another has.
    */
    const chromeOnly = [
      'tabs:close',
      'tabs:create',
      'tabs:activate',
      'window:close',
      'window:setOverlay',
      'split:setLayout',
      'split:assignTab',
      'overlay:present',
      'drag:start',
      'devtools:toggle',
      'nav:navigate',
      /*
        The element picker, both halves of it.

        `picker:start` has to be chrome-only because a document that could start the picker in itself
        could then propose rules for its own site, and `picker:barAction` is the other end of the same
        act: it is the press that *commits* one. A page that could reach it could confirm a selection the
        user was still looking at, or take back one they had just made, on a bar it cannot see.
      */
      'picker:start',
      'picker:barAction'
    ]
    const reachable = anyInternalInvokeChannels() as readonly string[]
    for (const channel of chromeOnly) {
      expect(reachable, channel).not.toContain(channel)
    }
  })

  it("does not let one internal page reach another one's operations", () => {
    /*
      The point of doing this per page rather than per class of page. A shared allowlist that had
      to contain `settings:set` for the settings page would have handed it to the start page too —
      and the start page is the one a website can link to most plausibly.
    */
    const forbidden: ReadonlyArray<[string, string]> = [
      ['start', 'settings:set'],
      ['start', 'settings:getAll'],
      ['start', 'history:query'],
      ['start', 'extensions:load'],
      ['settings', 'quicklinks:create'],
      ['settings', 'history:clear'],
      ['settings', 'extensions:load'],
      ['history', 'settings:set'],
      ['history', 'quicklinks:remove'],
      ['extensions', 'settings:set'],
      ['extensions', 'history:query']
    ]
    for (const [page, channel] of forbidden) {
      expect(mayInternalPageInvoke(page, channel), `${page} reaches ${channel}`).toBe(false)
    }
  })

  it('lets no opener channel be handed an internal address', () => {
    /*
      The same hole as the navigation lock, arriving from the side the lock cannot see.

      `history:open` and `bookmarks:open` both took `url: z.string()` and both routed through
      `navigateFromInput` → `resolveOmniboxInput`, which rejects `javascript:` and `data:` and hands the
      internal scheme through untouched. So the history page — a page any website may link to — could
      ask the core to navigate its own tab to the settings page, and come back with the settings
      channels. No web content and no exploit involved, and the `will-frame-navigate` handler in
      `Tab.ts` never sees it, because by then it *is* a core-initiated `loadUrl`. The bookmarks page had
      it worse: it may write the tree, so it could store its own target first.

      Asked of every `:open` channel rather than of the two by name, so an opener added later inherits
      the rule instead of quietly reopening the hole. The ones that take an id rather than an address —
      `quicklinks:open`, `downloads:open` — fail the first parse and are skipped, which is why the count
      is asserted at the end: a change that made every channel skip would otherwise pass.
    */
    const openers = INVOKE_CHANNELS.filter((channel) => channel.endsWith(':open'))
    let checked = 0

    for (const channel of openers) {
      const { request } = invokeContract[channel]
      if (!request.safeParse({ url: 'https://example.com/' }).success) continue
      checked += 1
      for (const forbidden of [
        'tessera://settings',
        // Upper case, because `URL.protocol` lower-cases and a `startsWith` check would not.
        'TESSERA://passwords',
        'tessera://history?q=1'
      ]) {
        expect(
          request.safeParse({ url: forbidden }).success,
          `${channel} accepts ${forbidden}`
        ).toBe(false)
      }
    }

    expect(checked, 'no opener channel takes an address any more').toBeGreaterThan(1)
  })

  it('calls ipcMain.handle only through the validating router', async () => {
    for (const file of await collect('src/main')) {
      if (file.relative.endsWith('ipc/router.ts')) continue
      const code = codeOnly(file.text)
      expect(code, `${file.relative} bypasses the router`).not.toMatch(/ipcMain\.handle\(/)
      expect(code, `${file.relative} uses an unvalidated channel`).not.toMatch(/ipcMain\.on\(/)
    }
  })

  it('checks the sender before dispatching', () => {
    const router = readFileSync(join(ROOT, 'src/main/ipc/router.ts'), 'utf8')
    const accessIndex = router.indexOf('decideAccess')
    const parseIndex = router.indexOf('definition.request.safeParse')
    expect(accessIndex).toBeGreaterThan(-1)
    // Who is calling, before what they are asking for.
    expect(accessIndex).toBeLessThan(parseIndex)
  })

  /**
   * Every request the core makes goes through Chromium's network stack, and so through the proxy rule
   * and the kill switch (U13).
   *
   * Node's global `fetch` and its `http`/`https` modules would compile, work, and leave by a way no
   * proxy setting reaches — for a filter list or an icon, that is the one request somebody set a proxy
   * up for. Electron's `net.fetch`, `session.fetch` and `networkFetch` are the ways in; each of those is
   * called as a method or by name, which is what this tells apart from the global.
   */
  it('makes no request past Chromium from the core', async () => {
    const files = await collect('src/main')
    expect(files.length).toBeGreaterThan(20)
    for (const file of files) {
      expect(networkBypasses(file.text), file.relative).toEqual([])
    }
  })

  it('would notice a global fetch or a Node HTTP import', () => {
    expect(networkBypasses("const r = await fetch('https://x.example/')")).toHaveLength(1)
    expect(networkBypasses('return fetch(url, { signal })')).toHaveLength(1)
    expect(networkBypasses('globalThis.fetch(url)')).toHaveLength(1)
    expect(networkBypasses("import { request } from 'node:https'")).toHaveLength(1)
    expect(networkBypasses("import http from 'node:http'")).toHaveLength(1)
    expect(networkBypasses("import * as https from 'https'")).toHaveLength(1)
    expect(networkBypasses("const { get } = require('node:http')")).toHaveLength(1)
    // The ways that do go through Chromium, and a method named `fetch` on an interface.
    expect(networkBypasses('await net.fetch(url)')).toEqual([])
    expect(networkBypasses('session.fetch(url, init)')).toEqual([])
    expect(networkBypasses('await this.#fetch(url)')).toEqual([])
    expect(networkBypasses('  fetch(input: string, init?: Init): Promise<Response>')).toEqual([])
    expect(networkBypasses("// fetch('https://x.example/')")).toEqual([])
    expect(networkBypasses("import { x } from 'node:http2-less'")).toEqual([])
  })

  it('registers one webRequest listener per event', async () => {
    // Electron keeps a single listener per webRequest event: a second registration
    // silently replaces the first, which is how a filter stops working with no
    // error at all.
    const files = await collect('src/main')
    const events = ['onBeforeRequest', 'onBeforeSendHeaders', 'onHeadersReceived']
    for (const event of events) {
      const registrations = files.flatMap((file) =>
        [...file.text.matchAll(new RegExp(`webRequest\\.${event}\\(`, 'g'))].map(
          () => file.relative
        )
      )
      // `RequestPipeline` registers `onBeforeRequest` twice: once to install and
      // once with null to remove it.
      const expected = event === 'onBeforeRequest' ? 2 : 1
      expect(registrations.length, `${event} registered in ${registrations.join(', ')}`).toBe(
        expected
      )
    }
  })
})

describe('internationalisation', () => {
  it('has no user-visible string literal in a component', async () => {
    // Spec 7 forbids hard-coded text. JSX text nodes are the usual leak.
    const components = (await collect('src/renderer')).filter((file) => file.path.endsWith('.tsx'))
    expect(components.length).toBeGreaterThan(0)

    for (const file of components) {
      // Text between tags, ignoring entities, single glyphs and interpolations.
      const textNodes = [...file.text.matchAll(/>\s*([A-Za-z][A-Za-z ,.'-]{4,})\s*</g)]
      const suspicious = textNodes
        .map((match) => match[1]!.trim())
        .filter((text) => !text.startsWith('t(') && text.split(' ').length > 1)
      expect(suspicious, `${file.relative} has untranslated text`).toEqual([])
    }
  })

  it('routes every visible label through the translator', async () => {
    const components = (await collect('src/renderer')).filter(
      (file) => file.path.endsWith('.tsx') && !file.path.endsWith('main.tsx')
    )
    for (const file of components) {
      const labels = [...file.text.matchAll(/aria-label=\{?"([^"]+)"/g)].map((m) => m[1])
      expect(labels, `${file.relative} has a literal aria-label`).toEqual([])
    }
  })
})

describe('window layering', () => {
  /**
   * The rule this protects: browser UI that has to appear *over* page content belongs to
   * the overlay surface, never to the chrome components.
   *
   * The chrome renderer is the window's bottom layer — tab content is drawn by native
   * views stacked on top of it, and those are opaque to hit testing as well as to the
   * eye. A dropdown rendered in a chrome component is therefore painted behind the page
   * and receives no clicks, while looking perfectly correct to every DOM query. That is
   * exactly how one shipped. See
   * `docs/solutions/ui-issues/chrome-popups-behind-content-views.md`.
   */
  const OVER_CONTENT_MARKERS = [
    { pattern: /role="menu"/, what: 'a menu container' },
    { pattern: /role="menuitem/, what: 'a menu item' },
    { pattern: /className="menu\b/, what: 'menu styling' }
  ]

  it('keeps over-content UI out of the chrome components', async () => {
    const components = (await collect('src/renderer/src/components')).filter((file) =>
      file.path.endsWith('.tsx')
    )
    expect(components.length, 'expected chrome components to scan').toBeGreaterThan(0)

    for (const file of components) {
      for (const { pattern, what } of OVER_CONTENT_MARKERS) {
        expect(
          pattern.test(file.text),
          `${file.relative} renders ${what}; it would be drawn behind the tab views. ` +
            'Present it on the overlay surface instead (src/renderer/src/surfaces).'
        ).toBe(false)
      }
    }
  })

  it('has an overlay surface that renders the menus instead', async () => {
    const surfaces = (await collect('src/renderer/src/surfaces')).filter((file) =>
      file.path.endsWith('.tsx')
    )
    expect(surfaces.length, 'expected an overlay surface to exist').toBeGreaterThan(0)
    const combined = surfaces.map((file) => file.text).join('\n')
    expect(combined, 'no surface renders a menu').toMatch(/role="menu"/)
  })

  it('adds tab views beneath the overlay layer', () => {
    // Appending a tab view would stack it *above* the overlay, and the newest tab would
    // then swallow every click meant for a menu.
    const controller = readFileSync(
      join(ROOT, 'src/main/browser/BrowserWindowController.ts'),
      'utf8'
    )
    expect(codeOnly(controller), 'a tab view is added without an explicit index').toMatch(
      /addChildView\(tab\.view,\s*0\)/
    )
  })

  it('keeps the overlay layer transparent so pages stay visible behind a menu', () => {
    const layer = readFileSync(join(ROOT, 'src/main/browser/OverlayLayer.ts'), 'utf8')
    // Electron parses hex alpha as AARRGGBB, alpha first. Getting that backwards yields
    // opaque black, which would paint over every page. The literal is the subject of this
    // check, so comments are stripped but strings are kept.
    expect(withoutComments(layer), 'the overlay layer has no transparent background').toMatch(
      /setBackgroundColor\('#00000000'\)/
    )
  })
})

describe('content security', () => {
  it('gives every HTML entry a policy', async () => {
    const pages = await collect('src/renderer', ['.html'])
    expect(pages.length).toBeGreaterThan(0)
    for (const page of pages) {
      expect(page.text, `${page.relative} has no CSP`).toMatch(/Content-Security-Policy/)
      // Bounded to the directive: `[^"]*` ran past the semicolon and matched the
      // 'unsafe-inline' belonging to style-src.
      expect(page.text, `${page.relative} allows inline script`).not.toMatch(
        /script-src[^;"]*'unsafe-inline'/
      )
      // style-src does allow inline, and that is a deliberate, narrow exception:
      // React writes element styles as attributes. It is called out here so the
      // exception stays visible rather than becoming folklore.
      expect(page.text, `${page.relative} should scope inline to styles only`).toMatch(
        /style-src[^;"]*'unsafe-inline'/
      )
      expect(page.text, `${page.relative} allows eval`).not.toMatch(/'unsafe-eval'/)
      expect(page.text, `${page.relative} allows any object`).toMatch(/object-src 'none'/)
    }
  })

  it('serves every page the privilege table names', () => {
    /*
      Two lists, in two files, that have to agree.

      `INTERNAL_PAGES` in `channels.ts` says which pages exist for the purpose of *privileges*;
      `KNOWN_PAGES` in `protocol.ts` says which addresses are *served*. `extensions` was in the first and
      not the second, so it had four channels granted to it and a 404 at its address — a page that was
      allowed to do things and could not be opened. Neither file's own tests could see that.
    */
    const channels = readFileSync(join(ROOT, 'src/shared/ipc/channels.ts'), 'utf8')
    const protocol = readFileSync(join(ROOT, 'src/main/protocol.ts'), 'utf8')
    const declared = /export const INTERNAL_PAGES = \[([\s\S]*?)\] as const/.exec(channels)?.[1]
    expect(declared, 'could not find INTERNAL_PAGES').toBeDefined()

    const pages = (declared?.match(/'([a-z-]+)'/g) ?? []).map((quoted) => quoted.slice(1, -1))
    expect(pages.length).toBeGreaterThan(2)
    const served = /const KNOWN_PAGES = new Set\(\[([\s\S]*?)\]\)/.exec(protocol)?.[1] ?? ''
    for (const page of pages) {
      expect(served, `${page} is privileged but not served`).toContain(`'${page}'`)
    }
  })

  describe('a build entry for every served address', () => {
    /*
      The reverse of the check above, and the gap that let `tessera://about` answer with a 404.

      `KNOWN_PAGES` says an address is served; the protocol handler then reads `internal/<page>.html`
      out of the built renderer. That file exists only if `electron.vite.config.ts` names the page as a
      Rollup input. `about` and `https-only` were in the first list and not the second, so the Help menu
      opened a page the build never produced — and nothing but a person clicking could see it.
    */

    /**
     * Served, but allowed to have no page yet. Empty since U8 built the HTTPS-only interstitial, and meant
     * to stay that way; the second test below fails the moment an entry here gets its page, so an
     * allowance cannot outlive the gap it excuses.
     */
    const PENDING_PAGES: readonly string[] = []

    const quotedNames = (block: string): string[] =>
      (block.match(/'([a-z-]+)'/g) ?? []).map((quoted) => quoted.slice(1, -1))

    const servedPages = (): string[] => {
      const protocol = readFileSync(join(ROOT, 'src/main/protocol.ts'), 'utf8')
      const block = /const KNOWN_PAGES = new Set\(\[([\s\S]*?)\]\)/.exec(protocol)?.[1]
      expect(block, 'could not find KNOWN_PAGES').toBeDefined()
      return quotedNames(withoutComments(block ?? ''))
    }

    /** The pages the renderer build emits: every `src/renderer/internal/<page>.html` Rollup input. */
    const builtPages = (): string[] => {
      // The whole file, comments removed: the renderer's inputs are the only place it names an
      // internal page's HTML, and a narrower parse would be one more thing to keep in step with it.
      const config = withoutComments(readFileSync(join(ROOT, 'electron.vite.config.ts'), 'utf8'))
      return [
        ...config.matchAll(/resolve\(projectRoot, 'src\/renderer\/internal\/([a-z-]+)\.html'\)/g)
      ].map((match) => match[1]!)
    }

    /** Served pages the build does not produce, apart from the ones explicitly still pending. */
    const withoutEntry = (
      served: readonly string[],
      built: readonly string[],
      pending: readonly string[]
    ): string[] => served.filter((page) => !built.includes(page) && !pending.includes(page))

    it('notices a served page with no build entry', () => {
      // The rule itself, on lists small enough to read: without this, a parser that found nothing
      // would make the real check below pass by comparing two empty lists.
      expect(withoutEntry(['start', 'about'], ['start'], [])).toEqual(['about'])
      expect(withoutEntry(['start', 'about'], ['start', 'about'], [])).toEqual([])
      expect(withoutEntry(['start', 'https-only'], ['start'], ['https-only'])).toEqual([])
    })

    it('builds every page KNOWN_PAGES serves', () => {
      const served = servedPages()
      const built = builtPages()
      expect(served.length, 'KNOWN_PAGES parsed as empty').toBeGreaterThan(5)
      expect(built.length, 'no internal page inputs found').toBeGreaterThan(5)

      expect(withoutEntry(served, built, PENDING_PAGES), 'served with no page to serve').toEqual([])
      for (const page of built) {
        expect(
          existsSync(join(ROOT, 'src/renderer/internal', `${page}.html`)),
          `${page}.html is a build input and does not exist`
        ).toBe(true)
      }
    })

    it('keeps the pending allowance down to pages that are really still missing', () => {
      const served = servedPages()
      const built = builtPages()
      for (const page of PENDING_PAGES) {
        expect(served, `${page} is pending but no longer served; drop it`).toContain(page)
        expect(
          built,
          `${page} has its build entry now; remove it from PENDING_PAGES`
        ).not.toContain(page)
      }
    })
  })

  describe('the about page', () => {
    /*
      `tessera://about` is served without privileges, deliberately (U7, and KTD3 for the HTTPS-only page
      that follows the same path). It says who the application is; it has nothing to ask the core. So it
      stays out of `INTERNAL_PAGES` — which also keeps `decideTabNavigation` letting the core open it — and
      takes its text from the bundled catalogue chosen by `navigator.language` instead of the bridge.
    */
    const ABOUT_SOURCES = [
      'src/renderer/internal/about.tsx',
      'src/renderer/internal/AboutPage.tsx',
      'src/renderer/internal/bundled-i18n.ts'
    ]

    it('is not a privileged page', () => {
      expect(INTERNAL_PAGES as readonly string[]).not.toContain('about')
      expect(INTERNAL_PAGE_INVOKE_CHANNELS).not.toHaveProperty('about')
    })

    it('reaches for no bridge', () => {
      for (const file of ABOUT_SOURCES) {
        const imports = valueImportsOf(readFileSync(join(ROOT, file), 'utf8'))
        for (const bridge of ['./bridge.js', './internal-calls.js', './useInternalI18n.js']) {
          expect(imports, `${file} imports ${bridge}`).not.toContain(bridge)
        }
        expect(codeOnly(readFileSync(join(ROOT, file), 'utf8')), file).not.toMatch(
          /tesseraInternal/
        )
      }
    })

    it('has a policy that allows no remote origin and no connection', () => {
      const about = readFileSync(join(ROOT, 'src/renderer/internal/about.html'), 'utf8')
      expect(about).toMatch(/default-src 'none'/)
      expect(about).toMatch(/connect-src 'none'/)
      expect(about).toMatch(/form-action 'none'/)
      expect(about).not.toMatch(/https?:/)
    })

    it('carries the version package.json declares, from the build constant', (context) => {
      requireFreshBuild('out/renderer', context.skip)
      const pkg = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8')) as {
        version: string
        license: string
      }
      const chunks = filesUnder(join(ROOT, 'out/renderer/assets')).filter((file) =>
        /\/about-[^/]*\.js$/.test(file)
      )
      expect(chunks.length, 'no about chunk in the build').toBe(1)
      const text = readFileSync(chunks[0]!, 'utf8')
      expect(text).toContain(JSON.stringify(pkg.version))
      expect(text).toContain(JSON.stringify(pkg.license))
      // Replaced at build time: an identifier left in the bundle is a ReferenceError on the page.
      expect(text).not.toMatch(/__TESSERA_(VERSION|LICENSE)__/)
    })
  })

  it('lets the start page reach no remote origin at all', () => {
    // Spec 1: favicons come from the local cache, never from a service on every
    // visit. A policy that permits no external origin makes that structural.
    const start = readFileSync(join(ROOT, 'src/renderer/internal/start.html'), 'utf8')
    expect(start).toMatch(/default-src 'none'/)
    expect(start).toMatch(/connect-src 'none'/)
    expect(start).not.toMatch(/https:/)
  })
})

describe('internal page scrolling', () => {
  /**
   * Every internal page can reach its own content, and none of them inherits the chrome's clipping.
   *
   * ## The defect, and why nothing else could have caught it
   *
   * `tokens.css` ends with the chrome UI's reset: `html, body { height: 100% }` and
   * `body { overflow: hidden }`. That is correct for the chrome renderer, which is one viewport-sized
   * window whose scrolling happens in regions inside it. Every internal page imports the same file —
   * for the palette, which is the whole reason it is shared — and inherits the clipping with it.
   *
   * The settings page did, and could not be scrolled at all: everything below the fold was rendered
   * and then cut off. It was reported twice. The first fix undid the clipping on the `.panel` *inside*
   * the page, which changed nothing, because a body exactly one viewport tall with `overflow: hidden`
   * clips whatever is in it however that thing is styled.
   *
   * No other level of the suite can see this. The rendering tests run in happy-dom, which does not
   * apply stylesheets and has no layout, so a page that renders every control correctly and shows
   * none of them scores identically. The smoke test cannot see it either — it drives a real window,
   * but "is there content below the fold" is a question nobody thought to ask it.
   *
   * ## Why the premise is asserted first
   *
   * If `tokens.css` stopped clipping, every check below would pass while proving nothing — the
   * classic vacuous fitness function. So the reset is asserted to still be there, and it is the
   * reason this test's failure message can name the fix.
   */
  const scrollableBody = (css: string): boolean => {
    // Rule blocks whose selector names `body`, which is where the answer has to be: an `overflow` on
    // an inner container cannot un-clip an ancestor.
    const pattern = /(?:^|\})([^{}]*\bbody\b[^{}]*)\{([^}]*)\}/g
    let match: RegExpExecArray | null
    while ((match = pattern.exec(css)) !== null) {
      if (/overflow(-y)?\s*:\s*(auto|scroll|visible)/.test(match[2]!)) return true
    }
    return false
  }

  it('has the chrome reset that internal pages have to answer', () => {
    const tokens = readFileSync(join(ROOT, 'src/renderer/src/tokens.css'), 'utf8')
    expect(
      tokens,
      'tokens.css no longer clips the body — the checks below have nothing left to protect against ' +
        'and should be removed rather than left passing'
    ).toMatch(/body\s*\{[^}]*overflow:\s*hidden/)
  })

  it('lets every internal page that imports the chrome reset scroll its own document', async () => {
    const sheets = (await collect('src/renderer/internal', ['.css'])).filter((file) =>
      file.text.includes('tokens.css')
    )
    expect(sheets.length, 'expected internal stylesheets importing tokens.css').toBeGreaterThan(0)

    for (const sheet of sheets) {
      expect(
        scrollableBody(withoutComments(sheet.text)),
        `${sheet.relative} imports the chrome reset, which sets body { overflow: hidden } and ` +
          'height: 100%. Nothing below the fold can be reached. Answer it in this file with an ' +
          'overflow on the body — `overflow-y: auto`, or `height: auto; min-height: 100%; ' +
          'overflow: visible` for a page whose document should grow.'
      ).toBe(true)
    }
  })

  it('undoes the full-height reset wherever it lets the document grow instead of scrolling it', async () => {
    /*
      The pair that has to travel together, and the half that is easy to forget.

      `overflow: visible` on a body that is still `height: 100%` does not scroll — it overflows a
      fixed-height box, and the viewport has no reason to grow. So a sheet choosing the
      grow-the-document route must also release the height; one choosing `overflow-y: auto` keeps the
      body a viewport tall on purpose and scrolls inside it, which is the other valid answer.
    */
    const sheets = (await collect('src/renderer/internal', ['.css'])).filter((file) =>
      file.text.includes('tokens.css')
    )

    for (const sheet of sheets) {
      const css = withoutComments(sheet.text)
      if (!/overflow(-y)?\s*:\s*visible/.test(css)) continue
      expect(
        /body\s*\{[^}]*height:\s*auto/.test(css) ||
          /html,\s*body\s*\{[^}]*height:\s*auto/.test(css),
        `${sheet.relative} sets overflow: visible on the body but leaves height: 100% from the chrome ` +
          'reset in force. A visible overflow out of a fixed-height box still cannot be scrolled to; ' +
          'add height: auto (with min-height: 100% to keep the background) beside it.'
      ).toBe(true)
    }
  })
})

describe('startup', () => {
  /*
    `index.ts` is excluded from coverage and cannot run under Node, so the order of its first statements
    is asserted here. Every rule these tests guard was once broken in that file with nothing to show it:
    a second instance called `app.quit()`, which returns, and went on to run `main()` against the
    running instance's profile; and the listeners for addresses from outside were attached after the
    session restore, so a link that started the browser was lost.
  */
  const ENTRY = 'src/main/index.ts'

  it('ends a second instance at the lock, before anything else can run', () => {
    const entry = codeOnly(readFileSync(join(ROOT, ENTRY), 'utf8'))
    const lock = entry.indexOf('requestSingleInstanceLock(')
    expect(lock, 'nothing asks for the single-instance lock').toBeGreaterThan(-1)

    // The first thing asked of `app` after the lock is to exit — not `quit`, which returns and lets the
    // rest of the module run.
    const next = /\bapp\.(\w+)\(/.exec(entry.slice(lock + 'requestSingleInstanceLock('.length))
    expect(next?.[1], 'the second instance is not ended right after the lock').toBe('exit')
  })

  it('runs nothing at the top level of the entry point outside the lock branch', () => {
    /*
      `app.exit` ends the process, but the statements after it are still code, and "it never gets there"
      is a claim about Electron that no test here can check. So every statement with an effect sits
      inside a branch that holds the lock: a bare call at the top level — the flags, the scheme, a
      listener, `main()` — is one a second instance would also run.

      A top-level line is one that starts in the first column; a call there, other than a conditional,
      is a statement of its own.
    */
    const entry = withoutComments(readFileSync(join(ROOT, ENTRY), 'utf8'))
    const bare = entry
      .split('\n')
      .filter((line) =>
        /^(?!(?:if|for|while|switch)\b)(?:void\s+)?[A-Za-z_$][\w$.]*\s*\(/.test(line)
      )
    expect(bare, 'these run in a second instance as well').toEqual([])
    expect(entry, 'main() is not started from the lock branch').toMatch(
      /if \(primaryInstance\) \{[^}]*void main\(\)/
    )
  })

  it('listens for addresses from outside before the first await', () => {
    /*
      macOS delivers the link that starts the browser as `open-url` before `ready`, and a second launch
      can arrive while the stores are opening. A listener attached after an `await` — as both were, at
      the end of `main()` — misses exactly those. Literals are kept for this check: the event names are
      what is being located.
    */
    const entry = withoutComments(readFileSync(join(ROOT, ENTRY), 'utf8'))
    const firstAwait = entry.search(/\bawait\b/)
    expect(firstAwait, 'the entry point no longer awaits anything').toBeGreaterThan(-1)
    for (const event of ['open-url', 'second-instance']) {
      const listener = entry.indexOf(`app.on('${event}'`)
      expect(listener, `nothing listens for ${event}`).toBeGreaterThan(-1)
      expect(listener, `${event} is attached after the first await`).toBeLessThan(firstAwait)
    }
  })

  it('reads the first launch its own address and delivers what was held only after the restore', () => {
    /*
      Windows and Linux hand a cold-start link over on the command line (`build/installer.nsh`
      registers `"%1"`), and nothing read it. And delivering before the restore would open the link in
      a window the restored ones then cover — or, with no window yet, in one of its own beside them.
    */
    const entry = codeOnly(readFileSync(join(ROOT, ENTRY), 'utf8'))
    expect(entry, 'the first instance ignores its own command line').toMatch(
      /firstExternalAddress\(\s*process\.argv\s*\)/
    )
    expect(entry, 'the second instance sends nothing with the lock').toMatch(
      /requestSingleInstanceLock\(\s*\{\s*url:\s*launchAddress\s*\}\s*\)/
    )
    const restore = entry.indexOf('applySessionRestore(')
    const delivery = entry.indexOf('externalAddresses.deliverTo(')
    expect(restore, 'the restore moved out of the entry point').toBeGreaterThan(-1)
    expect(delivery, 'nothing ever opens the held addresses').toBeGreaterThan(restore)
    expect(entry, 'the window is not chosen by the tested rule').toMatch(
      /externalAddressWindow\(\s*\w+\.byRecentFocus\s*\)/
    )
  })
})

describe('privacy invariants', () => {
  it('flushes every store that can buffer a write before the process exits', async () => {
    /*
      This test exists because the shutdown path was already wrong in four places at once.

      History, favicons, thumbnails and tab groups each arrived with a `flush()` and none was added to
      `before-quit`, so anything they had buffered when the user chose Quit was lost to a debounce timer
      that never fired — a visit from thirty seconds ago simply was not in the file. Nothing made that
      visible: the omission was in a different part of a different file from the store being added.

      Matched on the class name appearing in a `flushOnExit.push` line rather than on a count, so a
      fifth store cannot pass by coincidence.
    */
    const entry = readFileSync(join(ROOT, 'src/main/index.ts'), 'utf8')
    // The arrow's own `()` is why this matches the whole `push(() => name.` shape rather than
    // "anything up to a bracket": the first `)` is inside the arrow, not at the end of the call.
    const registered = [
      ...entry.matchAll(/flushOnExit\.push\(\(\)\s*=>\s*(\w+)\??\.(?:flush|whenIdle)\(/g)
    ].map((match) => match[1])
    expect(registered.length, 'expected stores to register for shutdown').toBeGreaterThan(3)

    const checked: string[] = []
    for (const file of await collect('src/main/data')) {
      // Only classes that buffer, and only ones the entry point opens. A file's *first* exported class
      // is not necessarily the store — `JsonStore.ts` leads with an error type — so the names are taken
      // from every `export class …Store` in the file, and `JsonStore` itself is the mechanism the others
      // are built on rather than something `index.ts` holds.
      const stores = [...file.text.matchAll(/export class (\w+Store)\b/g)]
        .map((match) => match[1])
        .filter((name) => name !== 'JsonStore')
      if (stores.length === 0) continue
      if (!/^\s{2}(?:async )?flush\(/m.test(file.text)) continue

      for (const store of stores) {
        // The variable in `index.ts` is the store's name with a lower-case first letter, or a plural of
        // it; matching case-insensitively on the stem catches a store nobody registered.
        const stem = (store ?? '').replace(/Store$/, '').toLowerCase()
        const found = registered.some((name) => (name ?? '').toLowerCase().startsWith(stem))
        expect(found, `${store ?? ''} has a flush() but nothing registers it in index.ts`).toBe(
          true
        )
        checked.push(store ?? '')
      }
    }
    expect(checked.length, 'expected to have checked several stores').toBeGreaterThan(3)
    // Named, because the newest store is the one most likely to be missing and least likely to be
    // noticed: a rename that took it out of this loop would leave the count above still passing.
    expect(checked).toEqual(
      expect.arrayContaining(['ArrangementStore', 'TabGroupStore', 'WorkspaceStore'])
    )
  })

  it('never starts the crash reporter', async () => {
    // Spec 4 and 8: no crash reports. Scanned on code only — the comment in
    // `main/index.ts` that documents the deliberate absence would otherwise fail
    // this test, which is how a fitness function gets weakened into uselessness.
    for (const file of await collect('src/main')) {
      expect(codeOnly(file.text), file.relative).not.toMatch(/crashReporter\s*\.\s*start/)
    }
  })

  it('keeps the search default on a privacy-friendly engine', () => {
    const definitions = readFileSync(join(ROOT, 'src/shared/settings/definitions.ts'), 'utf8')
    expect(definitions).toMatch(/'search\.defaultEngine':\s*def\([^)]*'duckduckgo'/s)
  })

  it('declares a colour token for every tab-group slot', () => {
    /*
      A slot with no token paints `var(--tab-group-teal)` — which resolves to nothing, so the chip
      draws with no colour at all and looks like a bug in the group rather than a missing line in a
      stylesheet. Nothing else would catch it: the palette compiles, the CSS parses, and the group
      works in every respect except being visible.
    */
    const palette = readFileSync(join(ROOT, 'src/shared/tabgroups/palette.ts'), 'utf8')
    const tokens = readFileSync(join(ROOT, 'src/renderer/src/tokens.css'), 'utf8')
    const block = /export const TAB_GROUP_COLORS = \[([\s\S]*?)\] as const/.exec(palette)?.[1]
    expect(block, 'could not find TAB_GROUP_COLORS').toBeDefined()
    const slots = (block?.match(/'([a-z]+)'/g) ?? []).map((quoted) => quoted.slice(1, -1))
    expect(slots.length).toBeGreaterThan(1)
    for (const slot of slots) {
      expect(tokens, slot).toContain(`--tab-group-${slot}:`)
    }
  })

  it('fetches no favicon from a remote host', async () => {
    // The URLs are recorded; nothing may retrieve them until the local cache
    // exists, or the feature would leak the favourites it is meant to protect.
    for (const file of await collect('src/main')) {
      expect(codeOnly(file.text), file.relative).not.toMatch(/fetch\(\s*favicon/i)
    }
  })
})

describe('resource discipline', () => {
  it('pairs every event subscription with a way off', async () => {
    // Spec 6: nothing may stay attached when a view closes.
    const files = (await collect('src/main')).filter((file) =>
      /window\.on\(|emitter\.on\(/.test(file.text)
    )
    for (const file of files) {
      expect(file.text, `${file.relative} subscribes without removing`).toMatch(/removeListener/)
    }
  })

  it('leaves the closed handler in the controller that owns what it tears down', () => {
    /*
      The one subscription the `window-events.ts` extraction was not allowed to take, named as such in
      `scripts/metrics.mjs` where the line-count bar that motivated the move is set: "the `closed` handler
      must stay — it is the window's own teardown, not a reaction to anything."

      It runs every disposer, destroys the overlay and every tab, closes the session slot and hands the
      window back to whoever opened it. All of that is private state, so a module able to do it would have
      to be handed the whole window — the exact reach the narrow host exists to refuse. And the pressure to
      move it is real: it sits one method away from nine handlers that did move, and moving it would take
      the file another eleven lines under the bar. That is a metric bought by widening the seam that made
      the file testable, which is the wrong trade and an invisible one.

      Anchored on the registration rather than on a line, because the controller is long and is edited
      often. Asserted from both ends: still here, and still not there.
    */
    const controller = withoutComments(
      readFileSync(join(ROOT, 'src/main/browser/BrowserWindowController.ts'), 'utf8')
    )
    expect(controller, 'nothing registers the window teardown any more').toMatch(
      /\.on\(\s*'closed'/
    )

    const events = withoutComments(
      readFileSync(join(ROOT, 'src/main/browser/window-events.ts'), 'utf8')
    )
    expect(
      events,
      'the teardown moved behind the host, which cannot reach what it disposes'
    ).not.toMatch(/'closed'/)
  })

  it('cleans up every renderer subscription', async () => {
    // Only callers, not the module that defines the helper: `bridge.ts` exports
    // `subscribe` and returns the preload's own unsubscribe, so requiring the word
    // there measured nothing.
    const callers = (await collect('src/renderer')).filter((file) => {
      const code = codeOnly(file.text)
      const calls = /(?:^|[^.\w])subscribe(?:QuickLinks)?\(/.test(code)
      const defines = code.includes('export function subscribe')
      return calls && !defines
    })

    expect(callers.length, 'expected at least one subscribing component').toBeGreaterThan(0)
    for (const file of callers) {
      // Two valid shapes: name the unsubscribe and call it in the cleanup, or
      // return the subscription straight out of the effect so React calls it. The
      // second is idiomatic and just as correct, so requiring the word
      // "unsubscribe" would have pushed App.tsx towards a worse spelling.
      const cleansUp =
        /unsubscribe|unsubscribers/.test(file.text) ||
        /return\s+subscribe(?:QuickLinks)?\(/.test(codeOnly(file.text))
      expect(cleansUp, `${file.relative} subscribes without cleaning up`).toBe(true)
    }
  })
})

describe('product identity', () => {
  /**
   * `tessera` is a working title, so the rename has to be cheap and provable.
   *
   * The scheme is the expensive half: it is not only a string but the address of every internal
   * page, so once a bookmark or a history entry points at `tessera://history`, changing it
   * breaks saved user data. These checks keep it in one place while that is still true.
   */
  const IDENTITY = 'src/shared/product.ts'

  it('defines the name, the scheme and the application id in one place', () => {
    const source = readFileSync(join(ROOT, IDENTITY), 'utf8')
    for (const name of ['PRODUCT_NAME', 'PRODUCT_SCHEME', 'APP_ID', 'INTERNAL_SCHEME']) {
      expect(source, `${IDENTITY} does not export ${name}`).toMatch(
        new RegExp(`export (const|function) ${name}\\b`)
      )
    }
  })

  /**
   * Files that still spell the scheme out, each with its reason.
   *
   * Named individually so the list can only shrink: adding an entry means writing down why. An
   * exception nobody has to justify becomes the rule.
   *
   * `RequestPipeline.ts` builds the HTTPS-only interstitial address by hand and should use
   * `internalUrl('https-only', { target })`. It is being edited by other work in flight.
   */
  const SCHEME_DEBT = new Set(['src/main/privacy/RequestPipeline.ts'])

  it('spells the internal URL scheme nowhere else', async () => {
    // Comments are stripped but string literals are kept: the literal *is* the subject here.
    for (const file of [...(await collect('src/shared')), ...(await collect('src/main'))]) {
      if (file.relative === IDENTITY) continue
      if (SCHEME_DEBT.has(file.relative)) continue
      /*
        Two precise forms rather than one loose prefix: the scheme as a URL, and the bare scheme
        as `URL.protocol` reports it. A looser pattern also flagged an operating-system keychain
        label that happens to start with the product name — a false positive teaches people to
        weaken the check, which is worse than not having it.
      */
      const code = withoutComments(file.text)
      const complaint =
        `${file.relative} hard-codes the internal URL scheme; build it with internalUrl() or ` +
        'compare against INTERNAL_SCHEME from shared/product.ts'
      expect(code, complaint).not.toMatch(/['"`]tessera:\/\//)
      expect(code, complaint).not.toMatch(/['"`]tessera:['"`]/)
    }
  })

  it('keeps the list of files that still spell out the scheme from growing', () => {
    // The point of the list is that it shrinks. This asserts its current size so an addition is
    // a deliberate, visible act rather than a quiet one.
    expect([...SCHEME_DEBT]).toEqual(['src/main/privacy/RequestPipeline.ts'])
  })

  it('keeps the product name out of translated sentences', async () => {
    /*
      A literal in prose means the rename has to edit two languages of copy, where a search-and-replace
      also hits the word in sentences that were never about the product. `{app}` is filled by
      `interpolate`, which always has the name available.

      **This read `catalog.ts` alone, and `catalog.ts` was split.** The messages moved to `catalog.en.ts`
      and `catalog.de.ts`; what stayed behind is the machinery over them and not one sentence of copy. So
      the assertion went on passing over an empty haystack, which is the worst way for a fitness function
      to fail — it does not go red, it stops looking, and nothing anywhere says so.

      Reading the directory rather than a file is the correction and not merely the fix: the next locale,
      and the next split, are covered without anybody remembering this test exists.
    */
    const catalogues = await collect('src/shared/i18n')
    expect(catalogues.length, 'the message catalogue left src/shared/i18n').toBeGreaterThan(2)

    const scanned = catalogues.map((file) => file.text).join('\n')
    // The placeholder the messages use *instead* of the name. Its absence would mean the sentences are
    // no longer in view, which is precisely the failure above.
    expect(
      scanned,
      'no message in the scan uses {app}, so the messages are somewhere else again'
    ).toContain('{app}')

    for (const file of catalogues) {
      // Comments stripped, string literals kept: a message is a literal, so the literal is the subject —
      // and a comment explaining this rule must not be the thing that trips it.
      const inMessages = [...withoutComments(file.text).matchAll(/'[^']*tessera[^']*'/g)].map(
        (match) => match[0]
      )
      expect(inMessages, `${file.relative} names the product directly`).toEqual([])
    }
  })

  it('lets the Windows installer take every name from a define', () => {
    /*
      The rename that did not reach a file nobody reads, and the reason this check exists rather than
      the rename simply being finished.

      `build/installer.nsh` registers the browser as a default-apps candidate and cleans those keys up
      again on uninstall. Every key in it said `ownbrowser` — the project's previous name — while
      `productName` said `tessera`. Nothing anywhere could see it: NSIS is not type-checked, not linted
      and not run by any test, and the symptom needs a Windows machine and a registry editor. The
      browser therefore offered itself to Windows under a name it was not installed under, and the
      uninstaller removed that other product's keys and left the real ones behind.

      Asserted as "no product name literal at all" rather than "says tessera", which is the direction
      that keeps working: the whole point of `${PRODUCT_NAME}` is that this file stops having an opinion
      about what the product is called.
    */
    const nsh = readFileSync(join(ROOT, 'build/installer.nsh'), 'utf8')
    // Comment lines are stripped — the prose above the macros explains the defect and names both
    // names, which is exactly what a naive scan would trip over.
    const script = nsh
      .split('\n')
      .filter((line) => !line.trimStart().startsWith(';'))
      .join('\n')

    for (const name of ['ownbrowser', 'tessera']) {
      expect(
        script.toLowerCase(),
        `build/installer.nsh writes "${name}" into the registry as a literal. Use \${PRODUCT_NAME} ` +
          'so a rename cannot leave this file behind — it already did once.'
      ).not.toContain(name)
    }
    // And the define really is what it uses, so the check above cannot pass by the file being empty.
    expect(script, 'build/installer.nsh no longer reads the product name from a define').toContain(
      '${PRODUCT_NAME}'
    )
  })

  it('gives the uninstaller a Start-menu entry, because that is where it was looked for', () => {
    /*
      Reported as there being no uninstaller for Windows. There is one — NSIS writes it into the
      install directory and registers it under `Uninstall`, so "Apps & features" has it — but with
      `perMachine: false` the install directory is `%LOCALAPPDATA%\Programs\<product>` rather than
      Program Files, and a user who looks in the obvious place and finds nothing is drawing a
      reasonable conclusion.

      The two halves are asserted together: the shortcut is created, and the uninstall macro removes
      it again. Only the first is the feature; only the second keeps an uninstall from leaving a
      Start-menu entry pointing at an executable that has deleted itself.
    */
    const nsh = readFileSync(join(ROOT, 'build/installer.nsh'), 'utf8')
    expect(nsh, 'no Start-menu shortcut is created for the uninstaller').toMatch(
      /CreateShortCut\s+"\$SMPROGRAMS\\[^"]*"\s+"\$INSTDIR\\\$\{UNINSTALL_FILENAME\}"/
    )
    const uninstallMacro = /!macro customUnInstall([\s\S]*?)!macroend/.exec(nsh)?.[1] ?? ''
    expect(uninstallMacro, 'the uninstaller leaves its own Start-menu shortcut behind').toMatch(
      /Delete\s+"\$SMPROGRAMS\\/
    )
  })

  it('has electron-builder actually include that script', () => {
    // The whole file is inert if `nsis.include` stops pointing at it, and the failure is silent: the
    // build succeeds, the installer works, and none of the system integration happens.
    const config = readFileSync(join(ROOT, 'electron-builder.yml'), 'utf8')
    expect(config, 'nsis.include no longer points at build/installer.nsh').toMatch(
      /include:\s*build\/installer\.nsh/
    )
  })
})

describe('continuous integration', () => {
  it('fails a missing or stale build in CI and skips it locally', () => {
    const at = { artifact: 'out/renderer/assets', newestSourceAt: 2_000 }

    const missingInCi = judgeBuild({ ...at, ci: true, builtAt: null })
    expect(missingInCi.kind).toBe('fail')
    // The message has to say what to do, not only what is wrong.
    expect(missingInCi.kind === 'check' ? '' : missingInCi.reason).toContain('pnpm build')

    expect(judgeBuild({ ...at, ci: true, builtAt: 1_000 }).kind, 'stale in CI').toBe('fail')
    expect(judgeBuild({ ...at, ci: false, builtAt: null }).kind, 'missing locally').toBe('skip')

    const staleLocally = judgeBuild({ ...at, ci: false, builtAt: 1_000 })
    expect(staleLocally.kind).toBe('skip')
    expect(staleLocally.kind === 'check' ? '' : staleLocally.reason).toMatch(/older than src\//)

    // Equal times count as fresh: a build that finishes in the same tick as the last save is current.
    expect(judgeBuild({ ...at, ci: true, builtAt: 2_000 }).kind).toBe('check')
    expect(judgeBuild({ ...at, ci: false, builtAt: 3_000 }).kind).toBe('check')
  })

  it('runs every gate on pull requests and on main, building before the tests', () => {
    /*
      Until this workflow existed the floors in `vitest.config.ts` were enforced by nothing: the only CI
      was the release, and it ran `pnpm test` without coverage. A floor that only a tag push can trip is
      a floor that trips after the merge, which is the moment it is least useful.

      `build` before `test:coverage` is not style. The bundle budgets read `out/`, and in CI a missing
      `out/` fails them — so the wrong order is a red pipeline rather than a silently skipped budget.

      `install-electron` before `test:coverage` because the package has no install script: the binary is
      fetched by whoever first requires `electron`, which was several test processes at once.
    */
    const gates = workflowCode('gates.yml')
    expect(gates, 'release.yml cannot call it without this').toMatch(/^ {2}workflow_call:/m)
    expect(gates, 'pull requests are not gated').toMatch(/^ {2}pull_request:/m)
    expect(gates, 'pushes to main are not gated').toMatch(/^ {2}push:\s*\n\s+branches:\s*\[main\]/m)

    const steps = [
      'pnpm install --frozen-lockfile',
      'pnpm exec install-electron',
      'pnpm run build',
      'pnpm run lint',
      'pnpm run format:check',
      'pnpm run test:coverage'
    ]
    // Whole `run:` lines, so `pnpm run build` is not found inside some longer command.
    const runs = [...gates.matchAll(/^\s*- run:\s*(.+?)\s*$/gm)].map((match) => match[1])
    for (const step of steps) expect(runs, `the gates do not run ${step}`).toContain(step)
    expect(runs.indexOf('pnpm run build'), 'the tests run before the build').toBeLessThan(
      runs.indexOf('pnpm run test:coverage')
    )
    expect(
      runs.indexOf('pnpm exec install-electron'),
      'the tests download Electron themselves'
    ).toBeLessThan(runs.indexOf('pnpm run test:coverage'))
  })

  it('lets no gate fail quietly', () => {
    /*
      The test above finds each step's `run:` line and nothing more, so it would stay green if a step
      beside it gained `continue-on-error: true`. That one line turns a gate into a log entry: the
      coverage floors or the build would still run, fail, and let the pull request through.

      The format check was the one temporary exception until the one-off reformat (U18 in the
      review-hardening plan) landed in 45d8111. Since then no gate may fail quietly.
    */
    const allowed: string[] = []
    // Each `continue-on-error` is attributed to the step it sits under — the `run:` command, or the
    // whole first line of a step that does something else. One outside any step is the job's own.
    const lenient: string[] = []
    let step = 'the job itself'
    for (const line of workflowCode('gates.yml').split('\n')) {
      const start = /^\s*-\s+(\w[\w-]*):\s*(.*?)\s*$/.exec(line)
      if (start) step = start[1] === 'run' ? start[2]! : `${start[1]}: ${start[2]}`
      if (/^\s*(?:-\s+)?continue-on-error:/.test(line)) lenient.push(step)
    }
    expect(lenient, 'a gate is allowed to fail').toEqual(allowed)
  })

  it('has the release take its gates from the same workflow as pull requests', () => {
    // A second copy of the gates would drift — the release's copy already had: no coverage, no format
    // check. Calling the one workflow is what keeps a release from being held to a lower bar than a PR.
    const release = workflowCode('release.yml')
    const jobs = workflowJobs(release)
    expect(jobs.get('gates'), 'release.yml has no gates job').toBeDefined()
    expect(jobs.get('gates')).toMatch(/^\s+uses:\s*\.\/\.github\/workflows\/gates\.yml\s*$/m)
    expect(release, 'release.yml runs a gate of its own').not.toMatch(
      /pnpm (?:run )?(?:lint|test|format:check)\b/
    )
    for (const name of ['release', 'publish', 'finish']) {
      expect(jobs.get(name), `${name} does not wait for the gates`).toMatch(
        /needs:\s*(?:gates\b|\[[^\]]*\bgates\b)/
      )
    }
  })

  it('grants write access only to the jobs that publish', () => {
    // Everything that runs code from dependencies — install, build, the test suite — runs read-only, so
    // a compromised package in the build cannot push to the repository or tamper with a release.
    for (const name of ['gates.yml', 'release.yml']) {
      expect(workflowCode(name), `${name} top-level permissions`).toMatch(
        /^permissions:\s*\n {2}contents: read\s*$/m
      )
    }
    const jobs = workflowJobs(workflowCode('release.yml'))
    for (const [name, block] of jobs) {
      const writes = /contents:\s*write/.test(block)
      expect(writes, `${name} ${writes ? 'must not have' : 'needs'} contents: write`).toBe(
        name === 'release' || name === 'publish' || name === 'finish'
      )
    }
  })

  it('pins every third-party action to a commit rather than a tag', () => {
    // A tag is a pointer its owner can move; a commit is not. The comment keeps the pin reviewable,
    // since nobody can tell from forty hex digits which release they are looking at.
    const directory = join(ROOT, '.github/workflows')
    const workflows = readdirSync(directory).filter((name) => /\.ya?ml$/.test(name))
    expect(workflows).toContain('gates.yml')
    for (const name of workflows) {
      const text = readFileSync(join(directory, name), 'utf8')
      for (const line of text.split('\n')) {
        const reference = /^\s*(?:-\s*)?uses:\s*(\S+)/.exec(line)?.[1]
        if (reference === undefined || reference.startsWith('./')) continue
        expect(line, `${name}: ${reference} is not pinned to a commit`).toMatch(
          /@[0-9a-f]{40}\s+#\s*v\d+(?:\.\d+)*\s*$/
        )
      }
    }
  })
})

describe('shutdown', () => {
  /*
    `before-quit` used to guard itself with one boolean: a second Cmd+Q during the flushes ran the
    clearing and every flush again, a hung write held the process forever, and the vault's own flush
    was not waited for when a lock had just emptied it. The sequence in `shutdown.ts` owns all of that
    now; these keep `index.ts` going through it rather than growing a guard of its own beside it.
  */
  const ENTRY_FILE = 'src/main/index.ts'

  it('quits only through the shutdown sequence', () => {
    const entry = withoutComments(readFileSync(join(ROOT, ENTRY_FILE), 'utf8'))
    expect(entry).toMatch(/app\.on\('before-quit', onBeforeQuit\)/)
    expect(entry, 'the quit is held other than by asking the sequence').toMatch(
      /function onBeforeQuit\(event: Electron\.Event\): void \{\s*if \(!shutdown\.beforeQuit\(beginShutdown\)\) event\.preventDefault\(\)\s*\}/
    )
    expect(entry, 'the sequence does not quit when it is done').toMatch(
      /new ShutdownSequence\(\{[\s\S]*?finish: \(report\) => \{[\s\S]*?app\.quit\(\)/
    )
    expect(
      codeOnly(readFileSync(join(ROOT, ENTRY_FILE), 'utf8')),
      'a guard of its own beside the sequence'
    ).not.toMatch(/shutdownComplete/)
  })

  it('stops the vault timer, seals the session and flushes the registry in the shutdown', () => {
    const entry = withoutComments(readFileSync(join(ROOT, ENTRY_FILE), 'utf8'))
    const begin = /function beginShutdown\(\): ShutdownWork \{[\s\S]*?\n\}/.exec(entry)?.[0] ?? ''
    expect(begin, 'passwords.dispose() is not in the shutdown').toMatch(/passwords\?\.dispose\(\)/)
    expect(begin).toMatch(/sessionStore\?\.seal\(\)/)
    expect(begin).toMatch(/flushes: flushOnExit\.entries\(\)/)
    // A lock after the quit began would start a write the ending process does not wait for.
    expect(entry).toMatch(/if \(!quitting\(\)\) void passwords\?\.lock\(\)/)
  })

  it('ends startup at its phase boundaries once a quit has begun, and catches up the clearing first', () => {
    const entry = withoutComments(readFileSync(join(ROOT, ENTRY_FILE), 'utf8'))
    const start = entry.indexOf('async function main()')
    const main = entry.slice(start, entry.indexOf('\n}\n', start))
    const check = /if \(quitting\(\)\) return/
    expect([...main.matchAll(/if \(quitting\(\)\) return/g)].length).toBeGreaterThanOrEqual(3)
    expect(main.indexOf('catchUpPendingClears(')).toBeGreaterThan(
      main.indexOf('await app.whenReady()')
    )
    // Both notes on the files, before protection, settings or any store opens (KTD7).
    expect(main.indexOf('catchUpPendingClears(')).toBeLessThan(
      main.indexOf('openLocalDataProtection(')
    )
    // Armed from the settings, before the first store that clearing on exit empties.
    expect(main.indexOf('watchExitNote(')).toBeGreaterThan(main.indexOf('SettingsStore.open('))
    expect(main.indexOf('watchExitNote(')).toBeLessThan(main.indexOf('FaviconStore.open('))
    expect(main.indexOf('if (quitting()) return')).toBeLessThan(
      main.indexOf('openLocalDataProtection(')
    )
    expect(
      main.slice(main.indexOf('PermissionStore.open('), main.indexOf('new WindowRegistry('))
    ).toMatch(check)
    expect(main.slice(main.indexOf('beginRun('), main.indexOf('applySessionRestore('))).toMatch(
      check
    )
  })

  it('names every write registered for shutdown, so a hung one can be reported', () => {
    const entry = readFileSync(join(ROOT, ENTRY_FILE), 'utf8')
    const pushes = (entry.match(/flushOnExit\.push\(/g) ?? []).length
    const named = [...entry.matchAll(/flushOnExit\.push\(\(\)\s*=>[^\n]*,\s*'[^']+'\)\n/g)].length
    expect(pushes).toBeGreaterThan(3)
    expect(named).toBe(pushes)
  })
})

describe('release hardening', () => {
  /*
    `ELECTRON_RENDERER_URL` was read in three places, none of them asking whether the build was
    packaged, so a variable in a shipped browser's environment could swap its whole UI for a remote
    page with the full bridge. The fuses and the debugging guard close the other ways in.
  */
  it('reads the dev server address only through devServerUrl', () => {
    const offenders: string[] = []
    for (const file of filesUnder(join(ROOT, 'src'))) {
      if (!/\.(ts|tsx)$/.test(file)) continue
      const path = relative(ROOT, file)
      if (path === join('src', 'main', 'startup-flags.ts')) continue
      if (readFileSync(file, 'utf8').includes('ELECTRON_RENDERER_URL')) offenders.push(path)
    }
    expect(
      offenders,
      'read devServerUrl(process.env, { packaged: app.isPackaged }) instead'
    ).toEqual([])
    for (const path of [
      'src/main/browser/BrowserWindowController.ts',
      'src/main/browser/OverlayLayer.ts',
      'src/main/protocol.ts',
      'src/main/ipc/router.ts'
    ]) {
      expect(withoutComments(readFileSync(join(ROOT, path), 'utf8')), path).toMatch(
        /devServerUrl\(process\.env, \{ packaged: app\.isPackaged \}\)/
      )
    }
  })

  it('ends a packaged build started with a debugging switch before the lock', () => {
    const entry = codeOnly(readFileSync(join(ROOT, 'src/main/index.ts'), 'utf8'))
    const guard = entry.search(
      /refusedDebugSwitch\(\s*\(\s*(\w+)\s*\)\s*=>\s*app\.commandLine\.hasSwitch\(\s*\1\s*\)/
    )
    expect(guard, 'the guard is not handed app.commandLine.hasSwitch').toBeGreaterThan(-1)
    expect(guard, 'the guard runs after the lock').toBeLessThan(
      entry.indexOf('requestSingleInstanceLock(')
    )
    const flags = withoutComments(readFileSync(join(ROOT, 'src/main/startup-flags.ts'), 'utf8'))
    const body = flags.slice(flags.indexOf('export function refusedDebugSwitch('))
    expect(body.slice(0, body.indexOf('\n}\n')), 'the guard reads argv itself').not.toMatch(
      /argv|process\./
    )
  })

  it('ships with the Node fuses off', () => {
    const block =
      /^electronFuses:\n((?: {2}.*\n)+)/m.exec(
        readFileSync(join(ROOT, 'electron-builder.yml'), 'utf8')
      )?.[1] ?? ''
    for (const fuse of [
      'runAsNode',
      'enableNodeOptionsEnvironmentVariable',
      'enableNodeCliInspectArguments'
    ]) {
      expect(block, `${fuse} is not switched off`).toMatch(new RegExp(`^ {2}${fuse}: false$`, 'm'))
    }
    expect(block, 'stays at its default until the chrome UI has its own scheme').not.toMatch(
      /grantFileProtocolExtraPrivileges/
    )
  })

  it('asks macOS for JIT only', () => {
    // Comments stripped: the plist explains the two removed keys by name.
    const plist = readFileSync(join(ROOT, 'build/entitlements.mac.plist'), 'utf8').replace(
      /<!--[\s\S]*?-->/g,
      ''
    )
    expect(plist).toContain('<key>com.apple.security.cs.allow-jit</key>')
    expect(plist).not.toContain('allow-unsigned-executable-memory')
    expect(plist).not.toContain('files.user-selected.read-write')
  })
})

describe('chrome surface guard', () => {
  /*
    Tabs had a navigation guard and a window-open handler; the chrome window and the overlay had
    neither, and the router trusted a chrome identity whatever document it held. Drag and drop is off
    by default in Electron 43, so this is depth rather than a door that stood open — which is why it
    is pinned at every layer rather than argued once.
  */
  for (const path of [
    'src/main/browser/BrowserWindowController.ts',
    'src/main/browser/OverlayLayer.ts'
  ]) {
    it(`keeps ${path} on its own document`, () => {
      const code = withoutComments(readFileSync(join(ROOT, path), 'utf8'))
      expect(code).toMatch(/'will-frame-navigate'/)
      expect(code).toMatch(/decideChromeNavigation\(/)
      expect(code).toMatch(/\.prevent\(\)/)
      expect(code).toMatch(/setWindowOpenHandler\(\(\) => \(\{ action: 'deny' \}\)\)/)
      expect(code).toMatch(/'will-attach-webview'/)
      expect(code).not.toMatch(/'will-navigate'/)
    })
  }

  it('subscribes the window guard through #on, before the first load', () => {
    const code = withoutComments(
      readFileSync(join(ROOT, 'src/main/browser/BrowserWindowController.ts'), 'utf8')
    )
    expect(code).toMatch(/this\.#on\(\s*'will-frame-navigate'/)
    expect(code).toMatch(/this\.#on\(\s*'will-attach-webview'/)
    const guard = code.indexOf('this.#guardChrome()')
    expect(guard).toBeGreaterThan(-1)
    expect(guard).toBeLessThan(code.indexOf('this.#loadChrome()'))
  })

  it('guards every overlay view it builds, in #ensureView', () => {
    const code = withoutComments(
      readFileSync(join(ROOT, 'src/main/browser/OverlayLayer.ts'), 'utf8')
    )
    const ensureView = code.slice(
      code.indexOf('#ensureView(): WebContentsView {'),
      code.indexOf('#load(view: WebContentsView)')
    )
    for (const marker of [
      "'will-frame-navigate'",
      "'will-attach-webview'",
      'setWindowOpenHandler('
    ]) {
      expect(ensureView).toContain(marker)
    }
    expect(ensureView.indexOf("'will-frame-navigate'")).toBeLessThan(
      ensureView.indexOf('this.#load(view)')
    )
  })

  it('refuses drops in both chrome renderers', () => {
    for (const path of ['src/renderer/src/main.tsx', 'src/renderer/src/overlay.tsx']) {
      const code = withoutComments(readFileSync(join(ROOT, path), 'utf8'))
      expect(code, path).toMatch(
        /addEventListener\('dragover', \(event\) => \{\s*event\.preventDefault\(\)/
      )
      expect(code, path).toMatch(
        /addEventListener\('drop', \(event\) => \{\s*event\.preventDefault\(\)/
      )
    }
  })

  it('hands the router the frame and the expected chrome address', () => {
    const router = withoutComments(readFileSync(join(ROOT, 'src/main/ipc/router.ts'), 'utf8'))
    expect(router).toMatch(/decideAccess\(channel, senderOf\(event\), chromeAddresses\)/)
    expect(router).toMatch(/isMainFrame: frame\.parent === null/)
  })
})

describe('store loading', () => {
  /*
    A file that failed its schema used to become defaults that the next write put over it, and a
    file from a newer version counted as failed. `store-load.ts` decides what a file is before
    anything is written; these keep every store on it and every deletion path taking the copies too.
  */
  it('classes every JSON store as critical or degradable, and only bookmarks, passwords and workspaces as critical', async () => {
    const critical: string[] = []
    const unclassed: string[] = []
    const classed: string[] = []
    for (const file of await collect('src/main/data')) {
      const code = withoutComments(file.text)
      if (!/JsonStore\.open(?:<[^>]*>)?\(/.test(code)) continue
      const name = file.relative.split(sep).join('/')
      if (!code.includes('criticality:')) unclassed.push(name)
      else classed.push(name)
      if (/criticality:\s*'critical'/.test(code)) critical.push(name)
    }
    expect(unclassed, 'a store that says nothing about what losing it costs').toEqual([])
    expect(classed).toEqual(
      expect.arrayContaining([
        'src/main/data/ArrangementStore.ts',
        'src/main/data/TabGroupStore.ts'
      ])
    )
    /*
      Workspaces joined on purpose (U21). They are made by hand and named, like bookmarks, and nothing
      else can recreate one; a `degradable` store would run a newer version's file on defaults and drop
      every save at exit while the menu reported it saved. Critical means the file is listed read-only
      instead and a save answers that it cannot. A store is added here only with a reason as good.
    */
    expect(critical.sort()).toEqual([
      'src/main/data/BookmarkStore.ts',
      'src/main/data/PasswordStore.ts',
      'src/main/data/WorkspaceStore.ts'
    ])
  })

  it('removes a category’s copies wherever the category is deleted', () => {
    const handlers = withoutComments(readFileSync(join(ROOT, 'src/main/ipc/handlers.ts'), 'utf8'))
    const downloads = withoutComments(
      readFileSync(join(ROOT, 'src/main/ipc/download-handlers.ts'), 'utf8')
    )
    const index = withoutComments(readFileSync(join(ROOT, 'src/main/index.ts'), 'utf8'))
    const vault = withoutComments(
      readFileSync(join(ROOT, 'src/main/passwords/PasswordVault.ts'), 'utf8')
    )
    expect(handlers).toMatch(/handle\('history:clear'[\s\S]*?await history\.discardCopies\(\)/)
    expect(downloads).toMatch(/handle\('downloads:clear'[\s\S]*?await discardCopies\(\)/)
    expect(index).toMatch(/discardDownloadCopies:\s*\(\)\s*=>\s*downloads\?\.discardCopies\(\)/)
    expect(vault).toMatch(/resetVault[\s\S]*?removeCopiesOf\(this\.#options\.documentPath\)/)

    // Clearing on exit (open stores) and its catch-up at the next start (files), KTD7.
    const clearing = withoutComments(
      readFileSync(join(ROOT, 'src/main/data/clear-data.ts'), 'utf8')
    )
    expect(clearing).toMatch(/history\.clear\(\)[\s\S]*?history\.discardCopies\(\)/)
    expect(clearing).toMatch(/downloads\.clear\(\)[\s\S]*?downloads\.discardCopies\(\)/)
    expect(clearing).toMatch(/favicons\.clear\(\)[\s\S]*?favicons\.discardCopies\(\)/)
    expect(clearing).toMatch(/thumbnails\.clear\(\)[\s\S]*?thumbnails\.discardCopies\(\)/)
    expect(clearing).toMatch(/removeFile\(target\)[\s\S]*?removeCopiesOf\(target\)/)
    expect(index).toMatch(/exitNote\.clearing\(\(categories\) =>\s*clearOnExit\(categories,/)
  })

  it('files every path of the profile in the data inventory, exactly once', () => {
    /*
      KTD7: clearing now, on exit, panic and backup all read the inventory. A file `paths.ts` gains
      without a row is a file none of them knows about — a history that panic leaves behind, a key
      that the backup carries off. So a new `*File()` or `*Dir()` fails here until it has a home.
    */
    const source = withoutComments(readFileSync(join(ROOT, 'src/main/paths.ts'), 'utf8'))
    const declared = [...source.matchAll(/export function (\w+(?:File|Dir))\(/g)].map(
      (match) => match[1]
    )
    const homes = [
      ...DATA_INVENTORY.flatMap((row) => row.files.map((name) => [name, row.category])),
      ...NEVER_BACKED_UP.files.map((name) => [name, 'never backed up']),
      ...OUTSIDE_INVENTORY.map((entry) => [entry.name, 'outside'])
    ]
    expect(declared.length, 'no path functions found; has paths.ts moved?').toBeGreaterThan(20)
    for (const name of declared) {
      const found = homes.filter(([home]) => home === name).map(([, where]) => where)
      expect(
        found,
        `${String(name)} is in the inventory ${String(found.length)} times`
      ).toHaveLength(1)
    }
    expect(
      homes.map(([name]) => name).filter((name) => !declared.includes(name)),
      'the inventory names a path paths.ts does not have'
    ).toEqual([])
  })
})

describe('public suffix list', () => {
  /*
    `configurePublicSuffixes` existed from the first commit and nothing called it, so every site
    under an unlisted suffix — `com.sg`, `myshopify.com` — was one site with its neighbours, and
    autofill offered passwords across them. These pin the wiring that finally installs a list.
  */
  const index = (): string => withoutComments(readFileSync(join(ROOT, 'src/main/index.ts'), 'utf8'))

  it('installs the list after the settings and before anything keyed on a site opens', () => {
    const entry = index()
    const load = entry.indexOf('await publicSuffixes.load()')
    expect(load, 'the list is never installed').toBeGreaterThan(-1)
    expect(load).toBeGreaterThan(entry.indexOf('SettingsStore.open('))
    expect(load).toBeLessThan(entry.indexOf('FaviconStore.open('))
    expect(load).toBeLessThan(entry.indexOf('UserRuleStore.open('))
    expect(entry).toMatch(/flushOnExit\.push\(\(\) => publicSuffixes\.whenIdle\(\)/)
  })

  it('fetches it through Chromium, in the filter lists’ channel and moment', () => {
    const entry = index()
    // `networkFetch` is `net.fetch` on the default session, behind its proxy rule and the kill switch (U13).
    expect(entry).toMatch(/readPublicSuffixBody\(await networkFetch\(/)
    expect(entry).toMatch(/const response = await networkFetch\(url\)/)
    const proxy = codeOnly(readFileSync(join(ROOT, 'src/main/session/proxy.ts'), 'utf8'))
    expect(proxy).toMatch(/export async function networkFetch[\s\S]*?return net\.fetch\(url\)\n\}/)
    expect(entry).toMatch(/toAscii: domainToASCII/)
    expect(entry.indexOf('publicSuffixes.refresh()')).toBeGreaterThan(
      entry.indexOf('filterSubscription.start()')
    )
  })

  it('lets only the subscription install a list, and keeps it with the profile', async () => {
    const callers = (await collect('src'))
      .filter((file) => /\bconfigurePublicSuffixes\(/.test(codeOnly(file.text)))
      .map((file) => file.relative.split(sep).join('/'))
      .filter((name) => name !== 'src/shared/url/domain.ts')
    expect(callers).toEqual(['src/main/privacy/PublicSuffixSubscription.ts'])
    const paths = withoutComments(readFileSync(join(ROOT, 'src/main/paths.ts'), 'utf8'))
    expect(paths).toMatch(/function publicSuffixDir\(\)[^{]*\{\s*return join\(userDataDir\(\)/)
  })
})

describe('image cache', () => {
  it('checks the image cache token before it asks a store', () => {
    /*
      Any web page may point an <img> at `tessera://favicon` or `tessera://thumbnail`, so a hit it
      could tell from a miss would say which sites the user has seen. The token is the only thing a
      page cannot supply, and it has to be checked before the store is asked.
    */
    const protocol = codeOnly(readFileSync(join(ROOT, 'src/main/protocol.ts'), 'utf8'))
    const body =
      /async function serveCachedImage\([\s\S]*?\{([\s\S]*?)\n\}/.exec(protocol)?.[1] ?? ''
    const check = body.indexOf('if (!route.tokenMatches(url)) return noImage()')
    expect(check, 'serveCachedImage no longer checks the token').toBeGreaterThanOrEqual(0)
    expect(
      body.indexOf('route.keyOf('),
      'the token is checked after the key is read'
    ).toBeGreaterThan(check)
    expect(
      body.indexOf('route.resolve('),
      'the token is checked after the store is asked'
    ).toBeGreaterThan(check)
    expect(protocol).toMatch(/tokenMatches: faviconTokenMatches, keyOf: faviconSiteOf/)
    expect(protocol).toMatch(/tokenMatches: thumbnailTokenMatches, keyOf: thumbnailPageOf/)
  })

  it('draws both image cache tokens per start, before the protocol can answer', () => {
    const entry = codeOnly(readFileSync(join(ROOT, 'src/main/index.ts'), 'utf8'))
    const registered = entry.search(/registerInternalProtocol\(\{/)
    const favicon = entry.search(/configureFaviconToken\(randomBytes\(16\)\.toString\(''\)\)/)
    const thumbnail = entry.search(/configureThumbnailToken\(randomBytes\(16\)\.toString\(''\)\)/)
    expect(registered, 'could not find registerInternalProtocol').toBeGreaterThanOrEqual(0)
    expect(favicon, 'no fresh favicon token per start').toBeGreaterThanOrEqual(0)
    expect(thumbnail, 'no fresh thumbnail token per start').toBeGreaterThanOrEqual(0)
    expect(favicon).toBeLessThan(registered)
    expect(thumbnail).toBeLessThan(registered)
  })

  it('lets no picture be dragged out of the interface', async () => {
    // Every <img>, not only cached ones: a cache address carries this run's token, and an image
    // dragged into a web page hands the page its address.
    let seen = 0
    for (const file of await collect('src/renderer', ['.tsx'])) {
      for (const element of withoutComments(file.text).match(/<img\b[\s\S]*?\/>/g) ?? []) {
        seen += 1
        expect(element, `${file.relative} has a draggable <img>`).toMatch(/draggable=\{false\}/)
      }
    }
    expect(seen, 'found no <img> at all, so the pattern no longer matches').toBeGreaterThanOrEqual(
      2
    )
  })
})

describe('permission host', () => {
  it('lets the window controller carry the whole permission host', () => {
    /*
      A dialog raised by a background tab once sat over whatever page was in front. The arbiter now
      waits for the asking tab; that only works while the controller reports every change it needs.
    */
    const controller = codeOnly(
      readFileSync(join(ROOT, 'src/main/browser/BrowserWindowController.ts'), 'utf8')
    )
    const registry = codeOnly(
      readFileSync(join(ROOT, 'src/main/browser/WindowRegistry.ts'), 'utf8')
    )
    expect(controller).toMatch(/export class BrowserWindowController implements PermissionHost\b/)
    // The telling moved to `permission-tabs.ts`; the controller still reports each change to it (U15).
    expect(controller).toMatch(/this\.#permissionTabs\.gone\(\)/)
    expect(controller).toMatch(/this\.#permissionTabs\.closed\(tab\)/)
    expect(controller).toMatch(/this\.#permissionTabs\.navigated\(source, source\.currentUrl\)/)
    expect(controller).toMatch(
      /this\.#permissionTabs\.activated\(this\.activeTabWebContentsId\(\)\)/
    )
    // A discarded tab's new view has a new id, and a question from it must still find its dialogue.
    expect(controller).toMatch(/this\.#permissionTabs\.replaced\(tab, newId\)/)
    expect(registry).toMatch(
      /this\.#deps\.permissions\.ask\(\s*request,\s*this\.controllerForWebContents\(webContents\.id\) \?\? null,\s*webContents\.id\s*\)/
    )
  })
})

describe('key store strength', () => {
  /*
    R14. Linux's basic text answers "encryption available" and protects nothing, so what the key store
    is worth is decided once, after `ready`, from the backend — and then carried rather than asked again.
  */
  it('asks for the Linux backend in one place only', async () => {
    const callers = (await collect('src'))
      .filter((file) => /\bgetSelectedStorageBackend\b/.test(codeOnly(file.text)))
      .map((file) => file.relative.split(sep).join('/'))
      .sort()
    expect(callers).toEqual([
      'src/main/crypto/keystore-strength.ts',
      // The declaration on `SafeStorageLike`, which is not a call.
      'src/main/crypto/local-data-key.ts'
    ])
  })

  it('classifies after ready and hands the same answer to the vault', () => {
    const entry = withoutComments(readFileSync(join(ROOT, 'src/main/index.ts'), 'utf8'))
    expect(entry).toMatch(
      /openLocalDataProtection\(\{\s*safeStorage,\s*platform: process\.platform,/
    )
    expect(entry).toMatch(/PasswordVault\.open\(\{[^}]*keystoreStrength: protection\.keystore,/)
    expect(entry.indexOf('openLocalDataProtection(')).toBeGreaterThan(
      entry.indexOf('app.whenReady()')
    )
  })
})

describe('backup and restore (U23)', () => {
  it('lets every setting declare whether a restore takes it over only when confirmed', () => {
    /*
      KTD18: a flag for every setting, so a key added without deciding it cannot slip into a restore
      unconfirmed. The type already refuses a missing key; this holds the same from the running table,
      and pins the settings the plan names as security-relevant to `true`.
    */
    expect(Object.keys(SECURITY_RELEVANT_SETTINGS).sort()).toEqual([...SETTINGS_KEYS].sort())
    for (const key of SETTINGS_KEYS) {
      expect(typeof SECURITY_RELEVANT_SETTINGS[key], key).toBe('boolean')
    }
    const named = [
      'network.proxyMode',
      'network.proxyUrl',
      'network.killSwitch',
      'network.secureDnsMode',
      'network.secureDnsServers',
      'privacy.httpsOnlyMode',
      'privacy.blockerOffForSites',
      'fingerprint.mode',
      'search.defaultEngine',
      'search.customEngineUrl',
      'session.customStartupUrl',
      'downloads.directory',
      'updates.channel'
    ] as const
    for (const key of named) expect(isSecurityRelevant(key), key).toBe(true)
    expect(isSecurityRelevant('appearance.theme')).toBe(false)
  })

  it('puts a staged restore in place after the catch-up and before any store opens (KTD7)', () => {
    const entry = withoutComments(readFileSync(join(ROOT, 'src/main/index.ts'), 'utf8'))
    const catchUp = entry.indexOf('await catchUpPendingClears(')
    const protection = entry.indexOf('await openLocalDataProtection(')
    const restore = entry.indexOf('await applyRestoreAtStart(protection)')
    expect(catchUp, 'the catch-up is gone').toBeGreaterThan(-1)
    expect(restore, 'the staged restore is never applied').toBeGreaterThan(protection)
    expect(protection).toBeGreaterThan(catchUp)
    const firstStore = Math.min(
      ...[...entry.matchAll(/\b\w+Store\.open\(/g)].map((match) => match.index)
    )
    expect(restore).toBeLessThan(firstStore)
    expect(restore).toBeLessThan(entry.indexOf('PasswordVault.open('))
    // The channels go up before the check that every channel has a handler.
    expect(entry.indexOf('installBackup(')).toBeGreaterThan(-1)
    expect(entry.indexOf('installBackup(')).toBeLessThan(entry.indexOf('registerIpcHandlers({'))
  })

  it('writes a restore only where the inventory says, never where an archive says', () => {
    /*
      KTD18: a target path from a name in the archive is how `../local-data.key` gets overwritten. The
      staging builds no path of its own: no `node:path`, and every write goes to `path(name)` or one of
      its two copies.
    */
    const staging = readFileSync(join(ROOT, 'src/main/backup/stage-restore.ts'), 'utf8')
    expect(importsOf(staging).filter((spec) => spec === 'node:path' || spec === 'path')).toEqual([])
    expect(codeOnly(staging)).not.toMatch(/\bjoin\(|\bresolve\(/)
  })
})

describe('the renderer on Preact', () => {
  /**
   * The React props Preact takes and does nothing with.
   *
   * The renderer is written against React's API and runs on `preact/compat`, which covers it — `onFocus`
   * bubbles, `onChange` on a field is `input`, `onDoubleClick` is `dblclick` — with one gap that fails
   * silently: `autoFocus`. React focused such an element itself when it was inserted; Preact only sets the
   * `autofocus` attribute, which Chromium honours for the first element a document loads with and not for
   * a field that appears on a double-click. The field comes up without the keys and nothing reports it.
   * `focusOnMount` is the replacement.
   */
  it('focuses on mount through a ref, never through `autoFocus`', async () => {
    const offenders = (await collect('src/renderer'))
      .filter((file) => /\bautoFocus\b/.test(codeOnly(file.text)))
      .map((file) => file.relative)
    expect(offenders).toEqual([])
  })

  /**
   * One Preact, reached as `react`. A module importing `preact/compat` by name works, and costs the React
   * Compiler's lint rules their knowledge of the hooks it uses — see the alias in `vitest.config.ts`.
   */
  it('imports the React API as `react`, not as `preact/compat`', async () => {
    const offenders = (await collect('src/renderer'))
      .filter((file) => importsOf(file.text).some((spec) => spec.startsWith('preact/compat')))
      .map((file) => file.relative)
    expect(offenders).toEqual([])
  })
})
