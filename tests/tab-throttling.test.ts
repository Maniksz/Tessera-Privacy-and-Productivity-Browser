import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { Session } from 'electron'
import { defaultSettings } from '@shared/settings/definitions.js'

/**
 * A tab nobody can see is slowed the way Chrome slows it; a tile on screen never is.
 *
 * Chromium goes by whether a view is *shown*, not by whether it has the focus, so four tiles side by side
 * are four visible pages. Switching throttling off for a view does not protect a tile from anything then:
 * Electron implements it as "this page is always visible", and a video in a tab behind the others went on
 * decoding frames for nobody.
 */

const electron = vi.hoisted(() => {
  const switches = new Map<string, string>()
  const views: Array<{ webPreferences: Record<string, unknown> }> = []
  return {
    switches,
    views,
    app: {
      commandLine: {
        appendSwitch: (name: string, value = ''): void => void switches.set(name, value)
      },
      setPath: (): void => undefined,
      getPath: (): string => '/tmp',
      disableHardwareAcceleration: (): void => undefined
    },
    WebContentsView: class {
      readonly webContents = { setWebRTCIPHandlingPolicy: (): void => undefined }
      constructor(options: { webPreferences: Record<string, unknown> }) {
        views.push(options)
      }
    }
  }
})

vi.mock('electron', () => electron)

const { applyRuntimeFlags } = await import('@main/runtime-flags.js')
const { createTabView } = await import('@main/browser/tab-view.js')

beforeEach(() => {
  electron.switches.clear()
  electron.views.length = 0
})

describe('a tab view', () => {
  it.each([true, false])('may be throttled once hidden, with the setting at %s', (setting) => {
    createTabView({
      // Only handed on to Electron, which is the fake above.
      session: null as unknown as Session,
      settings: { ...defaultSettings(), 'splitView.throttleInactiveTiles': setting },
      zoomPercent: null,
      focusOnNavigation: true
    })
    expect(electron.views[0]?.webPreferences['backgroundThrottling']).toBe(true)
  })
})

describe('the switches for the whole program', () => {
  it.each([true, false])(
    'never keep every renderer awake, with the setting at %s',
    (throttleBackgroundContent) => {
      applyRuntimeFlags({ hardwareAcceleration: true, throttleBackgroundContent })
      expect(electron.switches.has('disable-renderer-backgrounding')).toBe(false)
      expect(electron.switches.has('disable-background-timer-throttling')).toBe(false)
    }
  )

  it('keep tiles running in a window another one covers, unless the setting says otherwise', () => {
    applyRuntimeFlags({ hardwareAcceleration: true, throttleBackgroundContent: false })
    expect(electron.switches.has('disable-backgrounding-occluded-windows')).toBe(true)

    electron.switches.clear()
    applyRuntimeFlags({ hardwareAcceleration: true, throttleBackgroundContent: true })
    expect(electron.switches.has('disable-backgrounding-occluded-windows')).toBe(false)
  })
})
