import { beforeEach, describe, expect, it, vi } from 'vitest'
import { render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { MemoryRouter } from 'react-router-dom'

import type { RemoteDevice, UnattendedPerson } from '../../types/remote'

const api = vi.hoisted(() => ({
  fetchUnattendedPeople: vi.fn(),
  acceptUnattendedRequest: vi.fn(),
  declineUnattendedRequest: vi.fn(),
  removeUnattendedPerson: vi.fn(),
}))
vi.mock('../../services/api/remote', () => api)

const { default: UnattendedPeopleDialog } = await import('./UnattendedPeopleDialog')
const { RemoteApiError } = await import('../../services/api/client')

const device = { uuid: 'd-1', deviceName: 'Office PC', remoteId: '482 719 603', companyId: null } as RemoteDevice

const asking: UnattendedPerson = {
  uuid: 'a-1', name: 'Arjun Rao', email: 'arjun@example.test', active: false, waiting: true,
  requestedAt: '2026-12-12T09:00:00Z', acceptedAt: null, expiresAt: null, lastUsedAt: null,
}
const accepted: UnattendedPerson = {
  ...asking, active: true, waiting: false, requestedAt: null, acceptedAt: '2026-12-12T10:00:00Z', expiresAt: '2027-03-12T10:00:00Z',
}

function open() {
  const onChanged = vi.fn()
  render(
    <MemoryRouter>
      <UnattendedPeopleDialog device={device} onClose={vi.fn()} onChanged={onChanged} />
    </MemoryRouter>,
  )
  return onChanged
}

beforeEach(() => {
  Object.values(api).forEach((mock) => mock.mockReset())
})

describe('UnattendedPeopleDialog', () => {
  it('says who asks and what they could do, and accepts only on a second press', async () => {
    api.fetchUnattendedPeople.mockResolvedValue({ people: [asking] })
    api.acceptUnattendedRequest.mockResolvedValue({ people: [accepted] })
    const onChanged = open()

    expect(await screen.findByText('arjun@example.test')).toBeInTheDocument()
    await userEvent.click(screen.getByRole('button', { name: 'Accept Arjun Rao' }))
    expect(screen.getByText(/use the mouse and keyboard, and nobody has to accept/)).toBeInTheDocument()
    expect(api.acceptUnattendedRequest).not.toHaveBeenCalled()

    await userEvent.click(screen.getByRole('button', { name: 'Yes, allow for 90 days' }))
    expect(api.acceptUnattendedRequest).toHaveBeenCalledWith('d-1', 'a-1')
    const now = within(screen.getByRole('region', { name: 'Can connect now' }))
    expect(await now.findByText('Arjun Rao')).toBeInTheDocument()
    expect(now.getByText(/2027/)).toBeInTheDocument()
    expect(onChanged).toHaveBeenCalled()
  })

  it('declines, and ends access, in one press', async () => {
    api.fetchUnattendedPeople.mockResolvedValue({ people: [asking, { ...accepted, uuid: 'a-2', name: 'Asha' }] })
    api.declineUnattendedRequest.mockResolvedValue({ people: [{ ...accepted, uuid: 'a-2', name: 'Asha' }] })
    api.removeUnattendedPerson.mockResolvedValue({ people: [] })
    open()

    await userEvent.click(await screen.findByRole('button', { name: 'Decline Arjun Rao' }))
    expect(api.declineUnattendedRequest).toHaveBeenCalledWith('d-1', 'a-1')
    await userEvent.click(await screen.findByRole('button', { name: 'End the access of Asha' }))
    expect(api.removeUnattendedPerson).toHaveBeenCalledWith('d-1', 'a-2')
    expect(await screen.findByText('Only you.')).toBeInTheDocument()
    expect(screen.getByText(/482 719 603/)).toBeInTheDocument()
  })

  it('leads to turning two-step verification on when that is missing, and changes nothing', async () => {
    api.fetchUnattendedPeople.mockResolvedValue({ people: [asking] })
    api.acceptUnattendedRequest.mockRejectedValue(new RemoteApiError('TWO_STEP_SETUP_REQUIRED', 'It needs two-step verification.', 403))
    const onChanged = open()
    await userEvent.click(await screen.findByRole('button', { name: 'Accept Arjun Rao' }))
    await userEvent.click(screen.getByRole('button', { name: 'Yes, allow for 90 days' }))

    expect(await screen.findByText('It needs two-step verification.')).toBeInTheDocument()
    expect(screen.getByRole('link', { name: /Turn on two-step verification/ })).toBeInTheDocument()
    expect(onChanged).not.toHaveBeenCalled()
  })
})
