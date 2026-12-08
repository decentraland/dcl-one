import type { CollectionEvent, CollectionEventsPage } from '../events'
import { fromRemoteEvent } from './mappers'
import { BuilderServerError, request } from './transport'
import type { RemoteCollectionEvent, RemoteCollectionEventsPage } from './wire'

const REVIEW_CONFLICT_STATUS = 409
const COLLECTION_BUSY_STATUS = 503
const VALIDATION_LIMIT_STATUS = 429
const VALIDATION_RUNNING_MESSAGE = 'A validation is already in progress for this collection'
const COLLECTION_BUSY_MESSAGE = 'The collection is being updated, try again in a moment'

/** A 409 from the review endpoints (a run in progress, nothing new to validate, an open appeal): an answer, not a failure. */
export function isReviewConflict(error: unknown): boolean {
  return error instanceof BuilderServerError && error.status === REVIEW_CONFLICT_STATUS
}

export function isValidationRunning(error: unknown): boolean {
  return isReviewConflict(error) && (error as BuilderServerError).message === VALIDATION_RUNNING_MESSAGE
}

/** builder-server is busy with another update of the collection: the same action works on retry. A gateway 503 is not. */
export function isCollectionBusy(error: unknown): boolean {
  return (
    error instanceof BuilderServerError &&
    error.status === COLLECTION_BUSY_STATUS &&
    error.message === COLLECTION_BUSY_MESSAGE
  )
}

export class ValidationLimitError extends BuilderServerError {
  constructor(error: BuilderServerError) {
    super(error.message, error.status, error.data)
    this.name = 'ValidationLimitError'
  }
}

export function toValidationLimitError(error: unknown): unknown {
  const retryAt = (error as BuilderServerError | undefined)?.data as { retryAt?: unknown } | undefined
  return error instanceof BuilderServerError &&
    error.status === VALIDATION_LIMIT_STATUS &&
    typeof retryAt?.retryAt === 'string'
    ? new ValidationLimitError(error)
    : error
}

export async function requestCollectionValidation(address: string, collectionId: string): Promise<void> {
  try {
    await request<unknown>(address, 'POST', `/collections/${collectionId}/validations`, '', undefined, false)
  } catch (error) {
    throw toValidationLimitError(error)
  }
}

const APPEAL_ALREADY_OPEN_MESSAGE = 'There is already an open appeal for this collection'

export function isAppealAlreadyOpen(error: unknown): boolean {
  return error instanceof BuilderServerError && error.message === APPEAL_ALREADY_OPEN_MESSAGE
}

export async function appealCollectionCuration(address: string, collectionId: string, note?: string): Promise<void> {
  const body = note ? { note } : {}
  await request<unknown>(address, 'POST', `/collections/${collectionId}/curation/appeal`, '', body, false)
}

export type CollectionComment = { message: string; itemId?: string }

export async function postCollectionComment(
  address: string,
  collectionId: string,
  comment: CollectionComment
): Promise<CollectionEvent> {
  const remote = await request<RemoteCollectionEvent>(
    address,
    'POST',
    `/collections/${collectionId}/comments`,
    '',
    comment
  )
  return fromRemoteEvent(remote)
}

export async function fetchCollectionEvents(
  address: string,
  collectionId: string,
  { page, limit }: { page: number; limit: number }
): Promise<CollectionEventsPage> {
  const remote = await request<RemoteCollectionEventsPage>(
    address,
    'GET',
    `/collections/${collectionId}/events`,
    `?page=${page}&limit=${limit}`
  )
  return { ...remote, results: remote.results.map(fromRemoteEvent) }
}
