import { beforeEach, describe, expect, it, vi } from 'vitest'
import { render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { MemoryRouter } from 'react-router-dom'

import type { RemoteDevice } from '../../types/remote'

const api = vi.hoisted(() => ({ setUnattendedPassword: vi.fn(), removeUnattendedPassword: vi.fn() }))
vi.mock('../../services/api/remote', () => api)

const { default: UnattendedPasswordDialog } = await import('./UnattendedPasswordDialog')
const { RemoteApiError } = await import('../../services/api/client')

function open(overrides: Partial<RemoteDevice> = {}) {
  const onSaved = vi.fn()
  const device = { uuid: 'd-1', deviceName: 'Shop PC', companyId: null, unattendedPasswordSetAt: null, ...overrides } as RemoteDevice
  render(
    <MemoryRouter>
      <UnattendedPasswordDialog device={device} onClose={vi.fn()} onSaved={onSaved} />
    </MemoryRouter>,
  )
  return onSaved
}

beforeEach(() => {
  api.setUnattendedPassword.mockReset()
  api.removeUnattendedPassword.mockReset()
})

describe('UnattendedPasswordDialog', () => {
  it('says who gets in, and saves only a long enough password typed the same twice', async () => {
    api.setUnattendedPassword.mockResolvedValue({ device: {} })
    const onSaved = open()

    expect(screen.getByText(/can connect when nobody is there/)).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Remove password' })).not.toBeInTheDocument()

    const save = screen.getByRole('button', { name: 'Save password' })
    await userEvent.type(screen.getByLabelText('New password'), 'Monsoon-lamp 42')
    await userEvent.type(screen.getByLabelText('Type it again'), 'Monsoon')
    expect(screen.getByRole('alert')).toHaveTextContent('The two passwords are not the same.')
    expect(save).toBeDisabled()

    await userEvent.type(screen.getByLabelText('Type it again'), '-lamp 42')
    await userEvent.click(save)
    expect(api.setUnattendedPassword).toHaveBeenCalledWith('d-1', 'Monsoon-lamp 42')
    await waitFor(() => expect(onSaved).toHaveBeenCalled())
  })

  it('keeps the dialog open with the reason when it is refused', async () => {
    api.setUnattendedPassword.mockRejectedValue(new RemoteApiError('UNATTENDED_PASSWORD_WEAK', 'That password is too easy to guess.', 400))
    const onSaved = open()

    await userEvent.type(screen.getByLabelText('New password'), 'aaaaaaaaaa')
    await userEvent.type(screen.getByLabelText('Type it again'), 'aaaaaaaaaa')
    await userEvent.click(screen.getByRole('button', { name: 'Save password' }))

    expect(await screen.findByText('That password is too easy to guess.')).toBeInTheDocument()
    expect(onSaved).not.toHaveBeenCalled()
  })

  it('removes one that is set', async () => {
    api.removeUnattendedPassword.mockResolvedValue({ device: {} })
    const onSaved = open({ unattendedPasswordSetAt: '2026-12-12T08:00:00Z' })

    await userEvent.click(screen.getByRole('button', { name: 'Remove password' }))
    expect(api.removeUnattendedPassword).toHaveBeenCalledWith('d-1')
    await waitFor(() => expect(onSaved).toHaveBeenCalled())
  })
})
