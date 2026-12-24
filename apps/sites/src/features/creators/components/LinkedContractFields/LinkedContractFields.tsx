import { useEffect, useMemo, useRef } from 'react'
import { InfoOutlinedIcon } from '../Icons'
import type { ContractNetwork } from '@dcl/schemas'
import { Spinner, InputWebCreatorTools } from '@dcl/one-ui'
import { config } from '@/data/lib/creators/config'
import { useTranslation } from '@/data/lib/creators/intl'
import {
  checkLinkedContract,
  isAddressBeingTyped,
  isContractAddress,
  type LinkedContractCheck
} from '@/data/lib/creators/linkedContract'
import { getLinkedContractNetworks } from '@/data/lib/creators/thirdParty'
import { Select } from '../Select'

const CONTRACT_CHECK_DEBOUNCE_MS = 1000

export type LinkedContractFieldsValue = {
  network: ContractNetwork | null
  address: string
  /** Null until a full address sits on a picked network; 'ok' is what a submit needs. */
  check: LinkedContractCheck | 'checking' | null
}

export const EMPTY_LINKED_CONTRACT: LinkedContractFieldsValue = { network: null, address: '', check: null }

type Props = {
  value: LinkedContractFieldsValue
  onChange: (value: LinkedContractFieldsValue) => void
}

/** The NFT contract's network and address, checked on chain after a pause in typing (the legacy create modal's fields). */
export function LinkedContractFields({ value, onChange }: Props) {
  const { t } = useTranslation()
  const { network, address, check } = value
  const checkTimer = useRef<ReturnType<typeof setTimeout>>(undefined)
  const checkRun = useRef(0)
  const onChangeRef = useRef(onChange)
  onChangeRef.current = onChange
  const valueRef = useRef(value)
  valueRef.current = value

  const isProduction = config.get('ENVIRONMENT') === 'production'
  const networks = useMemo(() => getLinkedContractNetworks(isProduction), [isProduction])
  const networkOptions = useMemo(
    () => networks.map(option => ({ value: option, label: t(`linked_collection.networks.${option}`) })),
    [networks, t]
  )

  // Only the fields re-run the check; the parent's onChange is read through a ref so it never does.
  useEffect(() => {
    clearTimeout(checkTimer.current)
    const run = ++checkRun.current
    if (!network || !isContractAddress(address)) {
      onChangeRef.current({ network, address, check: null })
      return
    }
    onChangeRef.current({ network, address, check: 'checking' })
    checkTimer.current = setTimeout(() => {
      void checkLinkedContract(network, address).then(result => {
        // A keystroke that landed while the check ran is kept; its own effect run re-checks.
        const latest = valueRef.current
        if (run === checkRun.current && latest.network === network && latest.address === address) {
          onChangeRef.current({ network, address, check: result })
        }
      })
    }, CONTRACT_CHECK_DEBOUNCE_MS)
    return () => clearTimeout(checkTimer.current)
  }, [network, address])

  const contractError =
    check === 'not_nft'
      ? t('create_linked_collection_modal.error_not_nft')
      : check === 'error'
        ? t('create_linked_collection_modal.error_contract_check')
        : null

  return (
    <>
      <Select
        value={network}
        options={networkOptions}
        placeholder={t('create_linked_collection_modal.network_placeholder')}
        ariaLabel={t('create_linked_collection_modal.network')}
        labelShown
        testId="linked-network"
        onChange={next => onChange({ network: next, address, check })}
      />
      <InputWebCreatorTools
        label={t('create_linked_collection_modal.contract')}
        value={address}
        placeholder={t('create_linked_collection_modal.contract_placeholder')}
        spellCheck={false}
        autoComplete="off"
        error={contractError ?? undefined}
        hint={contractError ? undefined : t('create_linked_collection_modal.contract_hint')}
        hintIcon={<InfoOutlinedIcon fontSize="inherit" />}
        trailingIcon={
          check === 'checking' && <Spinner variant="light" size={20} data-testid="linked-contract-checking" />
        }
        data-testid="linked-contract-address-input"
        onChange={event => {
          const next = event.target.value.trim()
          if (!isAddressBeingTyped(next)) return
          onChange({ network, address: next, check })
        }}
      />
    </>
  )
}
