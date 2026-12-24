import { cleanup, fireEvent, render, screen } from '@testing-library/preact'
import { afterEach, describe, expect, it } from 'vitest'
import type { TabState } from '@shared/model.js'
import { TabBar } from '@renderer/components/TabBar.js'
import { shortcutTitles } from '@shared/shortcuts/format.js'

/** The speaker on a tab. It used to do nothing for a tab that no tile held, which is every background tab. */

interface Call {
  channel: string
  payload: unknown
}

function installBridge(): Call[] {
  const calls: Call[] = []
  const bridge = {
    invoke: (channel: string, payload?: unknown): Promise<unknown> => {
      calls.push({ channel, payload })
      return Promise.resolve({ ok: true })
    },
    on: () => () => {},
    channels: { invoke: [], event: [] }
  }
  Object.defineProperty(window, 'tessera', { value: bridge, configurable: true, writable: true })
  return calls
}

function tab(id: string): TabState {
  return {
    id,
    url: `https://example.com/${id}`,
    pendingInput: null,
    title: id,
    faviconUrl: null,
    loading: false,
    canGoBack: false,
    canGoForward: false,
    pinned: false,
    muted: false,
    audible: false,
    security: 'secure',
    blockedRequests: 0,
    zoomPercent: 100,
    tileIndex: null,
    unloaded: false
  }
}

function strip(...tabs: TabState[]): void {
  render(
    <TabBar
      tabs={tabs}
      groups={[]}
      arrangements={[]}
      activeTabId="front"
      leftInset={0}
      rightInset={0}
      titleWithShortcut={shortcutTitles('win32')}
    />
  )
}

afterEach(() => {
  cleanup()
})

describe('the speaker on a tab', () => {
  it('mutes a tab playing in the background', () => {
    const calls = installBridge()
    strip({ ...tab('front'), tileIndex: 0 }, { ...tab('back'), audible: true })
    fireEvent.click(screen.getByRole('button', { name: 'Mute tab' }))
    expect(calls).toEqual([{ channel: 'tabs:setMuted', payload: { tabId: 'back', muted: true } }])
  })

  it('stays on a muted tab whose page has fallen silent, and unmutes it', () => {
    const calls = installBridge()
    strip({ ...tab('front'), tileIndex: 0 }, { ...tab('back'), muted: true })
    fireEvent.click(screen.getByRole('button', { name: 'Unmute tab' }))
    expect(calls).toEqual([{ channel: 'tabs:setMuted', payload: { tabId: 'back', muted: false } }])
  })

  it('is absent from a quiet tab', () => {
    installBridge()
    strip(tab('front'))
    expect(screen.queryByRole('button', { name: 'Mute tab' })).toBeNull()
  })
})
