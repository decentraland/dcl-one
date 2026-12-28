import '@testing-library/jest-dom/vitest'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { parse } from 'postcss'
import { beforeEach, describe, expect, it } from 'vitest'
import { DECENTRALAND_SOCIALS, Footer, type FooterColumn } from './Footer'

const columns: FooterColumn[] = [
  {
    id: 'start',
    title: 'Getting started',
    links: [
      { label: 'Download', href: '/download' },
      { label: 'Docs', href: 'https://docs.example.org/' }
    ]
  },
  { id: 'resources', title: 'Resources', links: [{ label: 'Blog', href: '/blog' }] }
]

function renderFooter() {
  return render(
    <Footer
      logo={<img alt="Brand" />}
      newsletter={<p>Newsletter slot</p>}
      columns={columns}
      menuLabel="Menu"
      connectLabel="Connect"
      legal={[{ label: 'Privacy', href: '/privacy' }]}
      language={<button type="button">English</button>}
      copyright="© Brand"
    />
  )
}

function menuButton(name: string) {
  return screen.getByRole('button', { name })
}

describe('Footer', () => {
  describe('when laying out the footer', () => {
    const css = parse(
      readFileSync(join(process.cwd(), 'components/Footer/Footer.module.css'), 'utf8')
    )

    function declarations(selector: string, media?: string) {
      const values: Record<string, string> = {}
      css.walkRules(selector, (rule) => {
        const parent = rule.parent
        const query =
          parent?.type === 'atrule' && parent.name === 'media' ? parent.params : undefined
        if (query === media) {
          rule.walkDecls(({ prop, value }) => {
            values[prop] = value
          })
        }
      })
      return values
    }

    it('should use the page margin except in the accordion layout', () => {
      expect(declarations('.main').padding).toBe('var(--dcl-space-32) var(--dcl-layout-margin-x)')
      expect(declarations('.main', '(max-width: 990px)').padding).toBe(
        'var(--dcl-space-48) var(--dcl-space-16)'
      )
      expect(css.toString()).not.toMatch(/@media[^{]*1536px/)
    })

    it('should keep section titles stronger than the white links', () => {
      expect(declarations('.title')['font-weight']).toBe('600')
      expect(declarations('.link')).toMatchObject({
        'font-weight': '400',
        color: 'var(--dcl-neutrals-white)',
        'text-decoration': 'none'
      })
      expect(declarations('.link:hover')['text-decoration']).toBe('underline')
    })

    it('should keep the wordmark left aligned above the narrow accordion', () => {
      const narrow = '(max-width: 990px)'
      expect(declarations('.start', narrow)['align-items']).not.toBe('center')
      expect(declarations('.menu', narrow).display).toBe('flex')
      expect(declarations('.columns', narrow).display).toBe('none')
    })
  })

  describe('when it renders', () => {
    it('should draw the logo, the newsletter, the language and the copyright slots', () => {
      renderFooter()
      expect(screen.getByRole('img', { name: 'Brand' })).toBeInTheDocument()
      expect(screen.getByText('Newsletter slot')).toBeInTheDocument()
      expect(screen.getByRole('button', { name: 'English' })).toBeInTheDocument()
      expect(screen.getByText('© Brand')).toBeInTheDocument()
    })

    it('should open an external column link in a new tab and keep an internal one in place', () => {
      renderFooter()
      const footer = screen.getByRole('contentinfo')
      const [docs] = within(footer).getAllByRole('link', { name: 'Docs' })
      const [download] = within(footer).getAllByRole('link', { name: 'Download' })
      expect(docs).toHaveAttribute('target', '_blank')
      expect(docs).toHaveAttribute('rel', 'noopener noreferrer')
      expect(download).toHaveAttribute('href', '/download')
      expect(download).not.toHaveAttribute('target')
    })

    it('should name every Decentraland social link by its network and open it in a new tab', () => {
      renderFooter()
      for (const social of DECENTRALAND_SOCIALS) {
        const links = screen.getAllByRole('link', { name: social.name })
        links.forEach((link) => {
          expect(link).toHaveAttribute('href', social.href)
          expect(link).toHaveAttribute('data-icon-only', 'true')
          expect(link).toHaveAttribute('data-variant', 'primary')
          expect(link.querySelector('svg')).toHaveAttribute('aria-hidden', 'true')
          expect(link).toHaveAttribute('target', '_blank')
        })
      }
    })

    it('should draw the legal links as plain links', () => {
      renderFooter()
      const privacy = screen.getByRole('link', { name: 'Privacy' })
      expect(privacy).toHaveAttribute('href', '/privacy')
      expect(privacy).not.toHaveAttribute('target')
    })
  })

  describe('when a menu section is pressed', () => {
    it('should expand it', async () => {
      const user = userEvent.setup()
      renderFooter()
      await user.click(menuButton('Getting started'))
      expect(menuButton('Getting started')).toHaveAttribute('aria-expanded', 'true')
    })

    it('should collapse the section that was open', async () => {
      const user = userEvent.setup()
      renderFooter()
      await user.click(menuButton('Getting started'))
      await user.click(menuButton('Resources'))
      expect(menuButton('Getting started')).toHaveAttribute('aria-expanded', 'false')
      expect(menuButton('Resources')).toHaveAttribute('aria-expanded', 'true')
      expect(menuButton('Getting started').nextElementSibling).toHaveAttribute('inert')
      expect(menuButton('Resources').nextElementSibling).not.toHaveAttribute('inert')
    })

    it('should collapse it when pressed again', async () => {
      const user = userEvent.setup()
      renderFooter()
      await user.click(menuButton('Resources'))
      await user.click(menuButton('Resources'))
      expect(menuButton('Resources')).toHaveAttribute('aria-expanded', 'false')
    })
  })

  describe('when two footers use the same column identifiers', () => {
    let sections: { button: HTMLElement; panel: HTMLElement }[]

    beforeEach(async () => {
      const user = userEvent.setup()
      renderFooter()
      renderFooter()
      sections = []
      for (const footer of screen.getAllByRole('contentinfo')) {
        const content = within(footer)
        const button = content.getByRole('button', { name: 'Getting started' })
        await user.click(button)
        sections.push({ button, panel: content.getByRole('region', { name: 'Getting started' }) })
      }
    })

    it('should give each panel a unique ID', () => {
      expect(new Set(sections.map(({ panel }) => panel.id)).size).toBe(2)
    })

    it('should point each button to its own named panel', () => {
      for (const { button, panel } of sections) {
        expect(button).toHaveAttribute('aria-controls', panel.id)
      }
    })
  })

  describe('when its stylesheet is read', () => {
    const css = readFileSync(join(process.cwd(), 'components/Footer/Footer.module.css'), 'utf8')
    const reduced = css.slice(css.indexOf('@media (prefers-reduced-motion: reduce)'))

    it('should animate a menu section opening and closing', () => {
      expect(css).toMatch(/\.dropContent \{[^}]*transition:\s*max-height 0\.3s ease/)
    })

    it('should turn the section and chevron animations off under reduced motion', () => {
      expect(reduced).toMatch(/\.dropContent,\s*\.chevron \{\s*transition: none;/)
    })
  })
})
