import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { describe, expect, it, vi } from 'vitest'
import { QuickSetup, type QuickSetupProps } from './QuickSetup'

function formProps(props: Partial<QuickSetupProps> = {}): QuickSetupProps {
  return {
    phase: 'form',
    name: '',
    maxNameLength: 15,
    nameInvalid: false,
    inheritedEmail: null,
    email: '',
    subscribe: false,
    agree: false,
    bodyType: 'A',
    canSubmit: false,
    deploying: false,
    deployError: null,
    onNameChange: vi.fn(),
    onEmailChange: vi.fn(),
    onSubscribeChange: vi.fn(),
    onAgreeChange: vi.fn(),
    onBodyTypeChange: vi.fn(),
    onRandomize: vi.fn(),
    onSubmit: vi.fn(),
    onStartExploring: vi.fn(),
    ...props
  }
}

function renderSetup(props: Partial<QuickSetupProps> = {}) {
  const all = formProps(props)
  render(<QuickSetup {...all} />)
  return all
}

describe('when the profile setup checks the account', () => {
  it('should show only the progress', () => {
    renderSetup({ phase: 'checking' })
    expect(screen.getByRole('progressbar', { name: 'Checking your account' })).toBeInTheDocument()
    expect(screen.queryByRole('textbox')).toBeNull()
  })
})

describe('when the profile setup shows its form', () => {
  it('should name the required fields without their marks', () => {
    renderSetup()
    expect(screen.getByRole('textbox', { name: 'Username' })).toBeRequired()
    expect(
      screen.getByRole('checkbox', {
        name: "I agree with Decentraland's Terms of Use and Privacy Policy."
      })
    ).toBeRequired()
  })
})

describe('when the profile is saved', () => {
  it('should celebrate and start exploring on the button', async () => {
    const { onStartExploring } = renderSetup({ phase: 'ready' })
    expect(screen.getByRole('heading', { name: 'Your account is Ready!' })).toHaveFocus()
    await userEvent.click(screen.getByRole('button', { name: 'Start Exploring' }))
    expect(onStartExploring).toHaveBeenCalledOnce()
  })
})

describe('when the save failed', () => {
  it('should announce the error', () => {
    renderSetup({ deployError: 'The profile could not be saved.' })
    expect(screen.getByRole('alert')).toHaveTextContent('The profile could not be saved.')
  })

  it('should move the focus to the error once the save ends', () => {
    const { rerender } = render(<QuickSetup {...formProps({ deploying: true })} />)
    rerender(<QuickSetup {...formProps({ deployError: 'The profile could not be saved.' })} />)
    expect(screen.getByRole('alert')).toHaveFocus()
  })
})

describe('when the account signed in with an email', () => {
  it('should offer the newsletter as a checkbox instead of an email field', async () => {
    const { onSubscribeChange } = renderSetup({ inheritedEmail: 'player@example.com' })
    expect(screen.queryByRole('textbox', { name: 'Email' })).toBeNull()
    await userEvent.click(
      screen.getByRole('checkbox', {
        name: 'Subscribe to newsletter for updates on features, events, contests, and more.'
      })
    )
    expect(onSubscribeChange).toHaveBeenCalledWith(true)
  })
})

describe('when the account signed in without an email', () => {
  it('should ask for one', async () => {
    const { onEmailChange } = renderSetup()
    await userEvent.type(screen.getByRole('textbox', { name: 'Email' }), 'a')
    expect(onEmailChange).toHaveBeenCalledWith('a')
  })
})

describe('when the name breaks the rule', () => {
  it('should mark the username invalid and describe it with the rule', () => {
    renderSetup({ name: 'bad name', nameInvalid: true, maxNameLength: 15 })
    const username = screen.getByRole('textbox', { name: 'Username' })
    expect(username).toBeInvalid()
    expect(username).toHaveAccessibleDescription(
      expect.stringContaining('Use up to 15 letters and numbers, with no spaces or symbols.')
    )
  })
})

describe('when the email fails the check', () => {
  it('should mark the email invalid and say so', () => {
    renderSetup({ email: 'player@', emailInvalid: true })
    const email = screen.getByRole('textbox', { name: 'Email' })
    expect(email).toBeInvalid()
    expect(email).toHaveAccessibleDescription(
      expect.stringContaining('Enter a valid email address.')
    )
  })
})

describe('when the email is valid', () => {
  it('should not mark the email invalid', () => {
    renderSetup({ email: 'player@example.com' })
    expect(screen.getByRole('textbox', { name: 'Email' })).not.toBeInvalid()
  })
})

describe('when the player types a name', () => {
  it('should hand each change to the host', async () => {
    const { onNameChange } = renderSetup()
    await userEvent.type(screen.getByRole('textbox', { name: 'Username' }), 'p')
    expect(onNameChange).toHaveBeenCalledWith('p')
  })
})

describe('when the player accepts the terms', () => {
  it('should hand the agreement to the host', async () => {
    const { onAgreeChange } = renderSetup()
    await userEvent.click(
      screen.getByRole('checkbox', {
        name: "I agree with Decentraland's Terms of Use and Privacy Policy."
      })
    )
    expect(onAgreeChange).toHaveBeenCalledWith(true)
  })
})

describe('when the player picks a body type', () => {
  it('should hand body type B to the host', async () => {
    const { onBodyTypeChange } = renderSetup({ bodyType: 'A' })
    await userEvent.selectOptions(screen.getByRole('combobox', { name: 'Body type' }), 'B')
    expect(onBodyTypeChange).toHaveBeenCalledWith('B')
  })

  it('should hand body type A to the host', async () => {
    const { onBodyTypeChange } = renderSetup({ bodyType: 'B' })
    await userEvent.selectOptions(screen.getByRole('combobox', { name: 'Body type' }), 'A')
    expect(onBodyTypeChange).toHaveBeenCalledWith('A')
  })
})

describe('when the player randomizes the look', () => {
  it('should ask the host for a new one', async () => {
    const { onRandomize } = renderSetup()
    await userEvent.click(screen.getByRole('button', { name: 'RANDOMIZE' }))
    expect(onRandomize).toHaveBeenCalledOnce()
  })
})

describe('when the profile is being saved', () => {
  it('should disable every control and show that it is entering', () => {
    renderSetup({ deploying: true, canSubmit: true })
    expect(screen.getByRole('textbox', { name: 'Username' })).toBeDisabled()
    expect(screen.getByRole('textbox', { name: 'Email' })).toBeDisabled()
    expect(
      screen.getByRole('checkbox', {
        name: "I agree with Decentraland's Terms of Use and Privacy Policy."
      })
    ).toBeDisabled()
    expect(screen.getByRole('combobox', { name: 'Body type' })).toBeDisabled()
    expect(screen.getByRole('button', { name: 'RANDOMIZE' })).toBeDisabled()
    expect(screen.getByRole('button', { name: 'ENTERING...' })).toBeDisabled()
  })
})

describe('when the form cannot be submitted yet', () => {
  it('should keep the submit disabled', () => {
    renderSetup({ canSubmit: false })
    expect(screen.getByRole('button', { name: "LET'S GO" })).toBeDisabled()
  })
})

describe('when the form can be submitted', () => {
  it('should submit on the button', async () => {
    const { onSubmit } = renderSetup({ canSubmit: true, name: 'player', agree: true })
    await userEvent.click(screen.getByRole('button', { name: "LET'S GO" }))
    expect(onSubmit).toHaveBeenCalledOnce()
  })
})
