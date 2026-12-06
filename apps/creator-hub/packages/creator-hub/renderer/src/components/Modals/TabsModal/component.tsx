import { useId } from 'react';
import { cx } from '/@/lib/cx';
import Dialog from '/@/components/Modals/Dialog/Dialog';
import { CreatorIconButton as IconButton, Tabs as Tab, TabsBar } from '@dcl/one-ui';

import { CloseRoundedIcon } from '/@/atoms/icons-material';
import Text from '/@/atoms/Text';

import { t } from '/@/modules/store/translation/utils';

import './styles.css';

export type Props<T> = {
  open: boolean;
  onClose: () => void;
  title: string;
  icon?: React.ReactNode;
  tabs: { value: T; label: string }[];
  showTabs?: boolean;
  activeTab: T;
  onTabClick: (tab: T) => void;
  children: React.ReactNode;
  className?: string;
  orientation?: 'horizontal' | 'vertical';
};

function TabsModal<T>({
  open,
  onClose,
  title,
  icon,
  tabs = [],
  showTabs = true,
  activeTab,
  onTabClick,
  children,
  className = '',
  orientation = 'vertical',
}: Props<T>) {
  const titleId = useId();

  return (
    <Dialog
      bare
      open={open}
      size="small"
      className="TabsModalPaper"
      backdropClassName="TabsModalBackdrop"
      aria-labelledby={titleId}
    >
      <div className={`TabsModal ${className}`}>
        <div className="TabsModalHeader">
          <div className="TabsModalTitle">
            {icon}
            <Text
              id={titleId}
              variant="h6"
            >
              {title}
            </Text>
          </div>
          <IconButton
            aria-label={t('modal.close')}
            onClick={onClose}
          >
            <CloseRoundedIcon
              fontSize="medium"
              style={{ color: 'var(--white)' }}
            />
          </IconButton>
        </div>
        <div
          className={cx(
            'TabsModalLayout',
            orientation === 'horizontal' ? 'Horizontal' : 'Vertical',
          )}
        >
          {showTabs && (
            <TabsBar
              className="TabsList"
              scrollable
              orientation={orientation}
              appearance="creator"
              activation="manual"
              label={title}
            >
              {tabs.map(tab => (
                <Tab
                  key={`tab-${tab.value}`}
                  className="TabsModalTab"
                  appearance="creator"
                  selected={String(activeTab) === String(tab.value)}
                  onClick={() => {
                    if (String(activeTab) !== String(tab.value)) onTabClick(tab.value);
                  }}
                  label={tab.label}
                />
              ))}
            </TabsBar>
          )}
          <div className="TabsModalContent">{children}</div>
        </div>
      </div>
    </Dialog>
  );
}

export { TabsModal };
