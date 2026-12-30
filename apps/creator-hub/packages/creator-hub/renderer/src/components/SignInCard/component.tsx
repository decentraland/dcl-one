import { t } from '/@/modules/store/translation/utils';

import { EmptyState } from '../ManagePage/EmptyState';

type Props = {
  onClickSignIn: () => void;
  /** Why this page needs an account, in its own words. */
  title: string;
};

export function SignInCard({ onClickSignIn, title }: Props) {
  return (
    <div className="SignInCard">
      <EmptyState
        icon="wave"
        title={title}
        action={{ label: t('manage.sign_in.action'), variant: 'primary', onClick: onClickSignIn }}
      />
    </div>
  );
}
