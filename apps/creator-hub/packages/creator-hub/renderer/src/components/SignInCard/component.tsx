import { t } from '/@/modules/store/translation/utils';

import { EmptyState, type EmptyStateIcon } from '../ManagePage/EmptyState';

type Props = {
  icon: EmptyStateIcon;
  onClickSignIn: () => void;
  /** Why this page needs an account, in its own words. */
  title: string;
};

export function SignInCard({ icon, onClickSignIn, title }: Props) {
  return (
    <div className="SignInCard">
      <EmptyState
        icon={icon}
        size="page"
        title={title}
        action={{ label: t('manage.sign_in.action'), variant: 'tertiary', onClick: onClickSignIn }}
      />
    </div>
  );
}
