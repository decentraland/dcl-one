import { misc } from '#preload';

import { t } from '/@/modules/store/translation/utils';
import { CLAIM_NAME_URL, CREATE_EVENT_URL } from '/@/modules/utils';

import { Container } from '../Container';
import { ContentCard, ContentCardGrid } from '../ContentCard';
import { AddToCalendarIcon, CollectionsIcon, LandIcon, NameIcon } from '../Icons';
import { Navbar, NavbarItem } from '../Navbar';
import { Title } from '../Title';

import styles from './component.module.css';

const BUILDER_URL = 'https://decentraland.org/builder';
const COLLECTIONS_URL = 'https://decentraland.org/create/collections';

const CARDS = [
  { key: 'create_event', icon: <AddToCalendarIcon />, url: CREATE_EVENT_URL },
  { key: 'collections', icon: <CollectionsIcon />, url: COLLECTIONS_URL },
  { key: 'names', icon: <NameIcon />, url: CLAIM_NAME_URL },
  { key: 'land', icon: <LandIcon />, url: `${BUILDER_URL}/land` },
] as const;

export function MorePage() {
  return (
    <main className="MorePage">
      <Navbar active={NavbarItem.MORE} />
      <Container>
        <div className={styles.content}>
          <Title value={t('more.header.title')} />
          <ContentCardGrid>
            {CARDS.map(({ key, icon, url }) => (
              <ContentCard
                key={key}
                external
                icon={icon}
                title={t(`more.cards.${key}.title`)}
                description={t(`more.cards.${key}.description`)}
                onClick={() => misc.openExternal(url)}
              />
            ))}
          </ContentCardGrid>
        </div>
      </Container>
    </main>
  );
}
