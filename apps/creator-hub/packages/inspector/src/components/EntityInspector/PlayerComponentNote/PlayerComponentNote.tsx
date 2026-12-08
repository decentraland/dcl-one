import type { ReactNode } from 'react';

import { withSdk } from '../../../hoc/withSdk';
import type { SdkContextValue } from '../../../lib/sdk/context';
import { Message, MessageType } from '../../ui/Message';

import styles from './PlayerComponentNote.module.css';

type Props = {
  children: ReactNode;
  smartItem: { name: string; script: string };
};

export function sceneRunsScript(sdk: SdkContextValue, script: string): boolean {
  for (const [, value] of sdk.engine.getEntitiesWith(sdk.components.Script)) {
    if (value.value.some($ => $.path === script || $.path.endsWith(`/${script}`))) return true;
  }
  return false;
}

export const PlayerComponentNote = withSdk<Props>(({ sdk, children, smartItem }) => (
  <>
    <p className={styles.note}>{children}</p>
    {sceneRunsScript(sdk, smartItem.script) && (
      <Message
        type={MessageType.WARNING}
        text={`This scene has a ${smartItem.name} smart item. It sets this component when the scene starts, and its values replace the ones here.`}
      />
    )}
  </>
));
