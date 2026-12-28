/**
 * The profile gradient's stops, as `profile-tokens.css` declares them, for code that must reason about the colours
 * behind the profile (the readable name colour). `ProfileHeader.test.tsx` fails when the two disagree.
 */
export const PROFILE_GRADIENT = {
  start: '#7434b1',
  middle: '#481c6c',
  end: '#2b1040'
} as const
