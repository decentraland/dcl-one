import React from 'react';
import type { Entity } from '@dcl/ecs';
import { t } from '../../../../lib/i18n';
import { withSdk } from '../../../../hoc/withSdk';
import { CheckboxGroup, CheckboxField } from '../../../ui';
import { useAdminTools } from '../useAdminTools';
import './TextAnnouncementControl.css';

type Props = {
  entity: Entity;
};

const TextAnnouncementControl = withSdk<Props>(({ sdk, entity }) => {
  const [adminComponent, updateControl] = useAdminTools(entity, sdk.components.AdminTools);

  if (!adminComponent) return null;

  return (
    <div className="TextAnnouncementControl">
      <CheckboxGroup>
        <CheckboxField
          label={t('Show author on each announcement')}
          checked={adminComponent.textAnnouncementControl.showAuthorOnEachAnnouncement || false}
          onChange={e =>
            updateControl('textAnnouncementControl', {
              showAuthorOnEachAnnouncement: e.target.checked,
            })
          }
        />
      </CheckboxGroup>
    </div>
  );
});

export default React.memo(TextAnnouncementControl);
