import type { ReactNode } from 'react';
import { CalendarMonthIcon, LayersIcon, LinkIcon, LocationOnIcon } from '/@/atoms/icons-material';

import { misc } from '#preload';

import { t } from '/@/modules/store/translation/utils';
import { CLAIM_NAME_URL, CREATE_EVENT_URL } from '/@/modules/utils';

import { Container } from '../Container';
import { ContentCard, ContentCardGrid } from '../ContentCard';
import { Navbar, NavbarItem } from '../Navbar';
import { Title } from '../Title';

import styles from './component.module.css';

const BUILDER_URL = 'https://decentraland.org/builder';
const COLLECTIONS_URL = 'https://decentraland.org/create/collections';

function Section({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section className={styles.section}>
      <Title
        level="section"
        value={title}
      />
      <ContentCardGrid>{children}</ContentCardGrid>
    </section>
  );
}

export function MorePage() {
  return (
    <main className="MorePage">
      <Navbar active={NavbarItem.MORE} />
      <Container>
        <div className={styles.content}>
          <Title value={t('more.header.title')} />
          <Section title={t('more.cards.create.title')}>
            <ContentCard
              external
              icon={<CalendarMonthIcon />}
              title={t('more.cards.create.submit_event.title')}
              description={t('more.cards.create.submit_event.description')}
              onClick={() => misc.openExternal(CREATE_EVENT_URL)}
            />
            <ContentCard
              external
              icon={<LayersIcon />}
              title={t('more.cards.create.collections.title')}
              description={t('more.cards.create.collections.description')}
              onClick={() => misc.openExternal(COLLECTIONS_URL)}
            />
          </Section>
          <Section title={t('more.cards.manage.title')}>
            <ContentCard
              external
              icon={<LinkIcon />}
              title={t('more.cards.manage.names.title')}
              description={t('more.cards.manage.names.description')}
              onClick={() => misc.openExternal(CLAIM_NAME_URL)}
            />
            <ContentCard
              external
              icon={<LocationOnIcon />}
              title={t('more.cards.manage.land.title')}
              description={t('more.cards.manage.land.description')}
              onClick={() => misc.openExternal(`${BUILDER_URL}/land`)}
            />
          </Section>
        </div>
      </Container>
    </main>
  );
}
