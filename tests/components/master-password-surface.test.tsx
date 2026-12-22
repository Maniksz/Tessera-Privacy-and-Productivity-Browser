import { cleanup, render, screen } from '@testing-library/preact'
import { afterEach, describe, expect, it } from 'vitest'
import { MasterPasswordSurface } from '@renderer/surfaces/MasterPasswordSurface.js'

afterEach(() => {
  cleanup()
})

describe('a master password that is too short', () => {
  it('is refused with the length it needs', () => {
    render(
      <MasterPasswordSurface
        presentation={{
          kind: 'master-password',
          requestId: 'r1',
          purpose: 'set',
          step: 'new',
          filled: 4,
          problem: 'too-short',
          minLength: 12
        }}
      />
    )
    expect(screen.getByRole('alert').textContent).toBe('At least 12 characters.')
  })
})
