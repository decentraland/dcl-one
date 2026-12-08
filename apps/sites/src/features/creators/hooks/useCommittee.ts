import { useQuery } from '@tanstack/react-query'
import { isCommitteeMember } from '@/data/lib/creators/curation'

const COMMITTEE_STALE_MS = 60 * 60_000

const NO_MEMBERS: string[] = []

export function useCommittee(address: string | undefined) {
  const query = useQuery({
    queryKey: ['committee'],
    queryFn: async () => (await import('@/data/lib/creators/builder')).fetchCommittee(),
    staleTime: COMMITTEE_STALE_MS,
    enabled: !!address
  })
  const members = query.data
  return {
    members: members ?? NO_MEMBERS,
    isCurator: isCommitteeMember(members, address),
    isLoading: query.isLoading
  }
}
