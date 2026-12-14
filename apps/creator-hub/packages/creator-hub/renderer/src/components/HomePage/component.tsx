import React, { useCallback, useMemo, useState } from 'react';
import { useNavigate } from 'react-router';
import { useDispatch, useSelector } from 'react-redux';
import { Tooltip } from '@dcl/one-ui';
import { cx } from '/@/lib/cx';
import {
  ChevronRightIcon,
  OpenInNewIcon,
  MovieOutlinedIcon,
  MenuBookOutlinedIcon,
  RocketLaunchOutlinedIcon,
  CodeIcon,
  AccountTreeOutlinedIcon,
  WidgetsOutlinedIcon,
} from '/@/atoms/icons-material';
import IconButton from '/@/atoms/IconButton';
import Spinner from '/@/atoms/Spinner';
import Text from '/@/atoms/Text';

import { analytics, misc } from '#preload';

import { type Project } from '/shared/types/projects';
import NewScenePng from '/assets/images/new-scene.png';
import { useEditor } from '/@/hooks/useEditor';
import { useWorkspace } from '/@/hooks/useWorkspace';
import { addBase64ImagePrefix } from '/@/modules/image';
import { t } from '/@/modules/store/translation/utils';
import { actions } from '/@/modules/store/settings';
import { TEMPLATES } from '/@/modules/templates';
import type { AppState } from '../../modules/store';
import { UpdateAvailableModal } from '../Modals/UpdateAvailableModal';
import { CreateProject } from '../Modals/CreateProject';
import { Navbar, NavbarItem } from '../Navbar';
import { Footer } from '../Footer';
import { CreatorFundBanner } from './CreatorFundBanner';
import { DOCS, LearnTab, VIDEOS } from './resources';
import type { HomeCardProps, NewProjectPayload, RowProps } from './types';

import './styles.css';

/** Number of cards shown in each home row — one row's worth, no wrapping. */
const ROW_SIZE = 4;

/** Referenced by `fill: url(#…)` in styles.css. */
const DOC_ICON_GRADIENT_ID = 'HomeDocIconGradient';

const Row: React.FC<RowProps> = React.memo(({ title, description, children, onClickTitle }) => (
  <section className="HomeRow">
    <div
      className={cx('HomeRowHeader', { Clickable: !!onClickTitle })}
      onClick={onClickTitle}
    >
      <Text
        variant="h5"
        className="HomeRowTitle"
      >
        {title}
      </Text>
      <ChevronRightIcon className="HomeRowChevron" />
    </div>
    {description && <p className="HomeRowDescription">{description}</p>}
    {children}
  </section>
));

/** A Home row card (Figma scene-card, template-card, learn-video-card and learn-and-more-card). */
const HomeCard: React.FC<HomeCardProps> = React.memo(
  ({ title, description, imageUrl, videoUrl, icon, meta, action, external, onClick }) => {
    const handleClickAction = useCallback(
      (e: React.MouseEvent<HTMLButtonElement>) => {
        e.stopPropagation();
        action?.onClick();
      },
      [action],
    );

    return (
      <div
        className={cx('HomeCard', { Doc: !!icon })}
        onClick={onClick}
      >
        {icon ? (
          <div className="HomeCardIcon">{icon}</div>
        ) : (
          <div className="HomeCardThumbnail">
            {videoUrl ? (
              <video
                src={videoUrl}
                poster={imageUrl}
                muted
                loop
              />
            ) : (
              <div
                className="HomeCardImage"
                style={imageUrl ? { backgroundImage: `url(${imageUrl})` } : undefined}
              />
            )}
          </div>
        )}
        <div className="HomeCardInfo">
          <div className="HomeCardTitleRow">
            <Text
              variant="subtitle2"
              as="h6"
              className="HomeCardTitle"
            >
              {title}
            </Text>
            {action && (
              <Tooltip
                label={action.label}
                side="top"
                portal
              >
                <IconButton
                  className="HomeCardAction"
                  aria-label={action.label}
                  onClick={handleClickAction}
                >
                  {action.icon}
                </IconButton>
              </Tooltip>
            )}
            {external && <OpenInNewIcon className="HomeCardExternal" />}
          </div>
          {description && (
            <p
              className="HomeCardDescription"
              title={description}
            >
              {description}
            </p>
          )}
          {meta && <div className="HomeCardMeta">{meta}</div>}
        </div>
      </div>
    );
  },
);

const MyScenesRow: React.FC = React.memo(() => {
  const navigate = useNavigate();
  const { projects, isLoading, runProject } = useWorkspace();

  // Most recently updated first — the row is a shortcut to what the user last touched.
  const recentProjects = useMemo(
    () => [...projects].sort((a, b) => b.updatedAt - a.updatedAt).slice(0, ROW_SIZE),
    [projects],
  );

  const handleSeeAll = useCallback(() => navigate('/scenes'), [navigate]);
  const handleClickProject = useCallback(
    (project: Project) => () => runProject(project),
    [runProject],
  );

  if (isLoading)
    return (
      <Spinner
        ring="wide"
        role="progressbar"
        size={40}
        color="primary"
      />
    );
  if (recentProjects.length === 0) return null;

  return (
    <Row
      title={t('home.rows.my_scenes.title')}
      onClickTitle={handleSeeAll}
    >
      <div className="HomeCardList">
        {recentProjects.map(project => (
          <HomeCard
            key={project.path}
            title={project.title}
            imageUrl={project.thumbnail ? addBase64ImagePrefix(project.thumbnail) : undefined}
            meta={
              <>
                <i className="ParcelIcon" />
                {t('scene_list.parcel_count', { parcels: project.scene.parcels.length })}
              </>
            }
            onClick={handleClickProject(project)}
          />
        ))}
      </div>
    </Row>
  );
});

const TemplatesRow: React.FC = React.memo(() => {
  const navigate = useNavigate();
  const { createProject, getAvailableProject } = useWorkspace();
  const [newProject, setNewProject] = useState<NewProjectPayload | undefined>();

  const handleSeeAll = useCallback(() => navigate('/templates'), [navigate]);

  const handleClickTemplate = useCallback(
    (repo?: string) => async () => {
      const [error, data] = await getAvailableProject();
      if (error) return;
      const { name, path } = data;
      setNewProject({
        name,
        path: path.endsWith(name) ? path.slice(0, -name.length) : path,
        repo,
      });
    },
    [getAvailableProject],
  );

  const handleViewCode = useCallback(
    (repo: string) => () => {
      void analytics.track('Template Code Viewed', { template: repo });
      void misc.openExternal(repo);
    },
    [],
  );

  const handleCreateProject = useCallback(
    (value: { name: string; path: string }) => {
      if (!newProject) return;
      createProject({ ...newProject, ...value });
      setNewProject(undefined);
    },
    [createProject, newProject],
  );

  return (
    <>
      <Row
        title={t('home.rows.templates.title')}
        description={t('home.rows.templates.description')}
        onClickTitle={handleSeeAll}
      >
        <div className="HomeCardList">
          <HomeCard
            title={t('templates.new_scene.title')}
            description={t('templates.new_scene.description')}
            imageUrl={NewScenePng}
            onClick={handleClickTemplate()}
          />
          {/* -1 leaves room for the "Empty Scene" card so the row stays a single row. */}
          {TEMPLATES.slice(0, ROW_SIZE - 1).map(template => (
            <HomeCard
              key={template.id}
              title={template.title}
              description={template.description}
              imageUrl={template.imageUrl}
              videoUrl={template.videoUrl}
              action={{
                icon: <CodeIcon fontSize="inherit" />,
                label: t('templates.actions.code'),
                onClick: handleViewCode(template.repo),
              }}
              onClick={handleClickTemplate(template.repo)}
            />
          ))}
        </div>
      </Row>
      {newProject && (
        <CreateProject
          open
          initialValue={newProject}
          onClose={() => setNewProject(undefined)}
          onSubmit={handleCreateProject}
        />
      )}
    </>
  );
});

const LearnRow: React.FC = React.memo(() => {
  const navigate = useNavigate();
  const [tab, setTab] = useState<LearnTab>(LearnTab.VIDEOS);

  const handleSeeAll = useCallback(
    () => navigate(tab === LearnTab.VIDEOS ? '/learn/videos' : '/learn/docs'),
    [navigate, tab],
  );

  const handleClickResource = useCallback((url: string) => () => misc.openExternal(url), []);

  const docIcons = [
    <RocketLaunchOutlinedIcon />,
    <CodeIcon />,
    <AccountTreeOutlinedIcon />,
    <WidgetsOutlinedIcon />,
  ];

  return (
    <Row
      title={t('home.rows.learn.title')}
      description={t('home.rows.learn.description')}
      onClickTitle={handleSeeAll}
    >
      <div className="LearnTabs">
        <button
          className={cx('LearnTab', { active: tab === LearnTab.VIDEOS })}
          data-testid="learn-tab-videos"
          onClick={() => setTab(LearnTab.VIDEOS)}
        >
          <MovieOutlinedIcon fontSize="small" />
          {t('home.rows.learn.videos')}
        </button>
        <button
          className={cx('LearnTab', { active: tab === LearnTab.DOCS })}
          data-testid="learn-tab-docs"
          onClick={() => setTab(LearnTab.DOCS)}
        >
          <MenuBookOutlinedIcon fontSize="small" />
          {t('home.rows.learn.documentation')}
        </button>
      </div>
      {/* The doc cards paint their icon with this gradient (Figma learn-and-more-card). */}
      <svg
        className="HomeDocIconGradient"
        aria-hidden
        focusable="false"
      >
        <defs>
          <linearGradient
            id={DOC_ICON_GRADIENT_ID}
            x1="0"
            y1="0"
            x2="0"
            y2="1"
          >
            <stop offset="0" />
            <stop offset="1" />
          </linearGradient>
        </defs>
      </svg>
      <div className="HomeCardList">
        {tab === LearnTab.VIDEOS
          ? VIDEOS.slice(0, ROW_SIZE).map(video => (
              <HomeCard
                key={video.id}
                title={video.title}
                description={video.description}
                imageUrl={`https://img.youtube.com/vi/${video.id}/mqdefault.jpg`}
                onClick={handleClickResource(
                  `https://youtu.be/${video.id}${video.list ? `?list=${video.list}` : ''}`,
                )}
              />
            ))
          : DOCS.slice(0, ROW_SIZE).map((doc, idx) => (
              <HomeCard
                key={doc.url}
                title={doc.title}
                description={doc.description}
                icon={docIcons[idx % docIcons.length]}
                external
                onClick={handleClickResource(doc.url)}
              />
            ))}
      </div>
    </Row>
  );
});

export function HomePage() {
  const { version } = useEditor();
  const updateInfo = useSelector((state: AppState) => state.settings.updateInfo);
  const openNewUpdateModal = useSelector((state: AppState) => state.settings.openNewUpdateModal);
  const dispatch = useDispatch();

  return (
    <>
      <main
        className="HomePage"
        data-testid="home-page"
      >
        <Navbar active={NavbarItem.HOME} />
        <div className="HomeContent">
          <Text
            variant="h3"
            className="HomeTitle"
          >
            {t('home.header.title')}
          </Text>
          <CreatorFundBanner />
          <MyScenesRow />
          <TemplatesRow />
          <LearnRow />
        </div>
      </main>
      <UpdateAvailableModal
        open={openNewUpdateModal}
        onClose={() => dispatch(actions.setOpenNewUpdateModal(false))}
        version={updateInfo.version ?? ''}
      />
      {version && <Footer version={version} />}
    </>
  );
}
