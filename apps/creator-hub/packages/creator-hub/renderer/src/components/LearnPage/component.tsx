import { useState, type ReactNode } from 'react';
import { useNavigate } from 'react-router';
import { LinkIcon } from '/@/atoms/icons-material';
import { t } from '/@/modules/store/translation/utils';
import { tutorials } from '/@/modules/tutorials';
import { openLearnResource } from '/@/lib/openLearnResource';

import { Container } from '../Container';
import { ContentCard, ContentCardGrid } from '../ContentCard';
import { DialogButton } from '../DialogButton';
import { DocumentationIcon } from '../Icons';
import { LearnTab, LearnTabs } from '../LearnTabs';
import { Navbar, NavbarItem } from '../Navbar';
import { Title } from '../Title';

import styles from './component.module.css';

const DOCS = [
  { url: 'https://docs.decentraland.org/creator/', title: "Let's build the metaverse together" },
  {
    url: 'https://docs.decentraland.org/creator/scenes-sdk7/getting-started/sdk-101',
    title: 'About SDK',
  },
  {
    url: 'https://docs.decentraland.org/creator/scenes-sdk7/getting-started/dev-workflow',
    title: 'Development Workflow',
  },
  {
    url: 'https://docs.decentraland.org/creator/wearables/wearables-overview/',
    title: 'Wearable Overview',
  },
  {
    url: 'https://docs.decentraland.org/creator/emotes/emotes-overview/',
    title: 'Emotes Overview',
  },
  {
    url: 'https://docs.decentraland.org/creator/wearables-and-emotes/manage-collections/creating-collection/',
    title: 'Creating a Collection',
  },
];

const MORE = [
  { url: 'https://studios.decentraland.org/', title: 'Decentraland Studios' },
  {
    url: 'https://studios.decentraland.org/resources?sdk_version=SDK7&resource_type=Scene',
    title: 'Example Scenes',
  },
  { url: 'https://docs.decentraland.org/contributor/', title: 'Open Protocol Docs' },
];

function linkCards(links: { url: string; title: string }[], icon: ReactNode) {
  return links.map(({ url, title }) => (
    <ContentCard
      key={url}
      external
      icon={icon}
      title={title}
      onClick={() => openLearnResource('learn', 'doc', title, url)}
    />
  ));
}

export function LearnPage() {
  const navigate = useNavigate();
  const [tab, setTab] = useState(LearnTab.VIDEOS);
  const showVideos = tab === LearnTab.VIDEOS;

  return (
    <main className="LearnPage">
      <Navbar active={NavbarItem.LEARN} />
      <Container>
        <div className={styles.content}>
          <Title value={t('learn.header.title')} />
          <div className={styles.bar}>
            <LearnTabs
              value={tab}
              onChange={setTab}
            />
            <DialogButton
              type="button"
              tone="outline"
              size="sm"
              aria-label={`${t('learn.see_all')}: ${t(showVideos ? 'learn.header.videos' : 'learn.header.docs')}`}
              onClick={() => navigate(showVideos ? '/learn/videos' : '/learn/docs')}
            >
              {t('learn.see_all')}
            </DialogButton>
          </div>
          <ContentCardGrid>
            {showVideos ? (
              tutorials.map(({ id, list, title }) => (
                <ContentCard
                  key={id}
                  title={title}
                  imageUrl={`https://img.youtube.com/vi/${id}/mqdefault.jpg`}
                  onClick={() =>
                    openLearnResource(
                      'learn',
                      'video',
                      title,
                      `https://youtu.be/${id}?list=${list}`,
                    )
                  }
                />
              ))
            ) : (
              <>
                {linkCards(DOCS, <DocumentationIcon />)}
                {linkCards(MORE, <LinkIcon />)}
              </>
            )}
          </ContentCardGrid>
        </div>
      </Container>
    </main>
  );
}
