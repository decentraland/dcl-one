import { useTranslation } from '@/data/lib/creators/intl'
import { RequiredPermissionsView } from '@dcl/one-ui'

type Props = {
  permissions: string[]
  testId?: string
}

const DOCS_URL =
  'https://docs.decentraland.org/creator/scenes-sdk7/kinds-of-projects/scene-metadata#required-permissions'

/** Read-only list of the scene permissions a smart wearable declares (legacy ItemRequiredPermission). */
export function RequiredPermissions({ permissions, testId = 'required-permissions' }: Props) {
  const { t } = useTranslation()
  return (
    <RequiredPermissionsView
      title={t('required_permissions.title')}
      docsHref={DOCS_URL}
      docsLabel={t('required_permissions.learn_more')}
      emptyLabel={t('required_permissions.none')}
      permissions={permissions.map(id => ({ id, label: t(`required_permissions.permission.${id}`) }))}
      testId={testId}
    />
  )
}
