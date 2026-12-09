import '@testing-library/jest-dom/vitest'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { render, screen } from '@testing-library/react'
import { describe, expect, it } from 'vitest'
import { InputExplorerNames } from '../InputExplorerNames/InputExplorerNames'
import { InputWebCreatorTools } from '../InputWebCreatorTools/InputWebCreatorTools'

const css = readFileSync(join(__dirname, 'InputField.module.css'), 'utf8')

describe.each([InputWebCreatorTools, InputExplorerNames])('%o with a number', (Field) => {
  describe('when steppers is left out', () => {
    it('should keep the browser arrows and pass no steppers attribute to the input', () => {
      render(<Field label="Amount" type="number" />)
      const input = screen.getByRole('spinbutton', { name: 'Amount' })
      expect(input).not.toHaveAttribute('data-steppers')
      expect(input).not.toHaveAttribute('steppers')
    })
  })

  describe('when steppers is false', () => {
    it('should mark the input for the rule that hides its arrows', () => {
      render(<Field label="Amount" type="number" steppers={false} />)
      expect(screen.getByRole('spinbutton', { name: 'Amount' })).toHaveAttribute('data-steppers', 'hidden')
    })
  })
})

describe('the stylesheet of a field without steppers', () => {
  it('should hide the arrows of the marked input alone', () => {
    const marked = ".input[data-steppers='hidden']"
    expect(css).toContain(`${marked} {\n    -moz-appearance: textfield;`)
    expect(css).toContain(`${marked}::-webkit-outer-spin-button,`)
    expect(css).toContain(`${marked}::-webkit-inner-spin-button {\n    -webkit-appearance: none;`)
  })
})
