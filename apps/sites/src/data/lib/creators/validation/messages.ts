import { englishMessage, type Translate } from '../intl'
import type { ValidationIssue, ValidationResult } from './types'

/** The message of an issue we word ourselves. Results are cached, so it keeps the id to be translated when shown. */
export function ownMessage(messageId: string): Pick<ValidationIssue, 'message' | 'messageId'> {
  return { message: englishMessage(messageId), messageId }
}

/** The result with our own messages in the page's language; the rule book's stay in English. */
export function translateResult(result: ValidationResult, t: Translate): ValidationResult {
  return {
    issues: result.issues.map(issue => (issue.messageId ? { ...issue, message: t(issue.messageId) } : issue))
  }
}
