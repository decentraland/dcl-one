import { describe, expect, it } from 'vitest'
import { flattenMessages } from '../messages'
import en from './en.json'
import es from './es.json'
import fr from './fr.json'
import ja from './ja.json'
import ko from './ko.json'
import zh from './zh.json'
import { parse, type Node } from './format'

const english = flattenMessages(en)

/** The variables, select options and tags of a message, in a comparable form. */
function placeholders(message: string): string[] {
  const found = new Set(message.match(/<\/?\w+>/g))
  const visit = (nodes: Node[]) => {
    for (const node of nodes) {
      if (typeof node === 'string') continue
      if (node.kind === 'tag') visit(node.children)
      else if (node.kind === 'choice') {
        found.add(node.plural ? `{${node.name}}` : `{${node.name}: ${Object.keys(node.arms).sort().join('|')}}`)
        Object.values(node.arms).forEach(visit)
      } else found.add(`{${node.name}}`)
    }
  }
  visit(parse(message))
  return [...found].sort()
}

/** The plural forms a message uses, one list per plural; exact ones (`=0`) left out. */
function pluralForms(message: string): string[][] {
  const forms: string[][] = []
  const visit = (nodes: Node[]) => {
    for (const node of nodes) {
      if (typeof node === 'string') continue
      if (node.kind === 'tag') visit(node.children)
      if (node.kind !== 'choice') continue
      if (node.plural) forms.push(Object.keys(node.arms).filter(form => !form.startsWith('=')))
      Object.values(node.arms).forEach(visit)
    }
  }
  visit(parse(message))
  return forms
}

function problemsOf(locale: string, messages: Record<string, string>): string[] {
  const problems: string[] = []
  const categories: string[] = new Intl.PluralRules(locale).resolvedOptions().pluralCategories
  for (const key of Object.keys(english)) if (!(key in messages)) problems.push(`${locale}: ${key} is missing`)
  for (const [key, message] of Object.entries(messages)) {
    if (!(key in english)) {
      problems.push(`${locale}: ${key} is not in en.json`)
      continue
    }
    try {
      const expected = placeholders(english[key]).join(' ')
      const actual = placeholders(message).join(' ')
      if (actual !== expected) problems.push(`${locale}: ${key} has "${actual}" and English has "${expected}"`)
      for (const forms of pluralForms(message)) {
        const unknown = forms.filter(form => !categories.includes(form))
        if (unknown.length > 0) problems.push(`${locale}: ${key} has plural forms it never uses: ${unknown.join(', ')}`)
        if (!forms.includes('other')) problems.push(`${locale}: ${key} lacks the plural form "other"`)
        if (categories.includes('one') && !forms.includes('one') && pluralForms(english[key]).flat().includes('one'))
          problems.push(`${locale}: ${key} lacks the plural form "one"`)
      }
    } catch {
      problems.push(`${locale}: ${key} can't be parsed`)
    }
  }
  return problems
}

describe('the translations of en.json', () => {
  it.each(Object.entries({ es, fr, zh, ko, ja }))('%s has its keys, variables and tags', (locale, messages) => {
    expect(problemsOf(locale, flattenMessages(messages))).toEqual([])
  })

  it('names the language and the key of each problem', () => {
    const [first, second, ...others] = Object.keys(english)
    const messages = Object.fromEntries(others.map(key => [key, english[key]]))
    const problems = problemsOf('es', { ...messages, [first]: `${english[first]} {extra}`, unused: '' })
    expect(problems).toEqual([
      `es: ${second} is missing`,
      `es: ${first} has "{extra}" and English has ""`,
      'es: unused is not in en.json'
    ])
  })
})
