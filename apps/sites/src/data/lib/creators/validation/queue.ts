import { createLimiter } from '../limiter'

export const MAX_CONCURRENT = 2

export const limited = createLimiter(MAX_CONCURRENT)
