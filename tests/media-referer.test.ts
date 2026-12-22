import { describe, expect, it } from 'vitest'
import { refererFor } from '@shared/media/referer.js'

/** The policy a download is held to: `strict-origin-when-cross-origin`, on what the page sent. */
describe('the referrer a download sends', () => {
  it.each([
    ['https://a.example/w?v=1#t', 'https://a.example/v.mp4', 'https://a.example/w?v=1'],
    ['https://u:p@a.example/w', 'https://a.example/v.mp4', 'https://a.example/w'],
    ['https://a.example/w?v=1', 'https://cdn.example/v.mp4', 'https://a.example/'],
    ['http://a.example/w', 'https://cdn.example/v.mp4', 'http://a.example/'],
    ['http://a.example/w', 'http://a.example/v.mp4', 'http://a.example/w'],
    // Down from an encrypted page to a plain connection: nothing.
    ['https://a.example/w', 'http://a.example/v.mp4', null],
    ['file:///Users/x/page.html', 'https://cdn.example/v.mp4', null],
    ['', 'https://cdn.example/v.mp4', null],
    ['https://a.example/w', 'nonsense', null]
  ])('%s to %s', (observed, target, expected) => {
    expect(refererFor(observed, target)).toBe(expected)
  })
})
