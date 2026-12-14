import { useCallback, useState } from 'react';
import { useNavigate } from 'react-router';
import { CodeIcon } from '/@/atoms/icons-material';
import Text from '/@/atoms/Text';

import { useWorkspace } from '/@/hooks/useWorkspace';
import { ProjectCard } from '/@/components/ProjectCard';
import { t } from '/@/modules/store/translation/utils';
import { TEMPLATES, Difficulty, type Template } from '/@/modules/templates';

import NewScenePng from '/assets/images/new-scene.png';

import { analytics, misc } from '#preload';
import { Container } from '../Container';
import { FilterPills, FiltersBar, SelectField, type FilterOption } from '../FiltersBar';
import { Navbar, NavbarItem } from '../Navbar';
import { Title } from '../Title';
import { TutorialsWrapper } from '../Tutorials';
import { CreateProject } from '../Modals/CreateProject';

import { SortBy, type ModalType, type CreateProjectValue } from './types';
import { sortTemplatesBy } from './utils';

import './styles.css';

// A chip that matches no template would only ever filter down to the Empty Scene card.
const DIFFICULTY_FILTERS = (
  [
    { value: Difficulty.EASY, label: 'templates.filters.difficulty.easy' },
    { value: Difficulty.INTERMEDIATE, label: 'templates.filters.difficulty.medium' },
    { value: Difficulty.HARD, label: 'templates.filters.difficulty.hard' },
  ] satisfies FilterOption<Difficulty>[]
).filter(({ value }) => TEMPLATES.some($ => $.difficulty === value));

const SORT_OPTIONS: FilterOption<SortBy>[] = [
  { value: SortBy.DEFAULT, label: 'templates.sort.default' },
  { value: SortBy.NEWEST, label: 'templates.sort.newest' },
];

export function TemplatesPage() {
  const navigate = useNavigate();
  const { createProject, getAvailableProject } = useWorkspace();
  const [openModal, setOpenModal] = useState<ModalType | undefined>();
  const [templates, setTemplates] = useState(TEMPLATES);
  const [sortBy, setSortBy] = useState(SortBy.DEFAULT);
  const [difficulty, setDifficulty] = useState<Difficulty | undefined>();

  const handleBack = useCallback(() => {
    navigate(-1);
  }, [navigate]);

  const handleClickTemplate = useCallback(
    (repo?: string) => async () => {
      void analytics.track('Template Clicked', { template: repo ?? 'empty' });
      const [error, data] = await getAvailableProject();
      if (!error) {
        const { name, path } = data;
        const payload = {
          name,
          path: path.endsWith(name) ? path.slice(0, -name.length) : path,
          repo,
        };
        setOpenModal({ type: 'create-project', payload });
      }
    },
    [getAvailableProject],
  );

  const handleCreateProject = useCallback(
    (value: CreateProjectValue) => {
      createProject(value);
      setOpenModal(undefined);
    },
    [createProject],
  );

  const handleViewCode = useCallback(
    ({ repo }: Template) =>
      () => {
        void analytics.track('Template Code Viewed', { template: repo });
        misc.openExternal(repo);
      },
    [],
  );

  const handleClickDifficulty = useCallback((value?: Difficulty) => {
    void analytics.track('Templates Filtered', { difficulty: value ?? 'all' });
    setDifficulty(value);
    setTemplates(value ? TEMPLATES.filter($ => $.difficulty === value) : TEMPLATES);
  }, []);

  const handleSort = useCallback((value: SortBy) => {
    setSortBy(value);
  }, []);

  const count = templates.length + 1; // +1 for empty scene...

  return (
    <main
      className="TemplatesPage"
      data-testid="templates-page"
    >
      <Navbar active={NavbarItem.TEMPLATES} />
      <Container>
        <TutorialsWrapper>
          <Title
            value={t('templates.title')}
            onBack={handleBack}
          />
          <FiltersBar>
            <Text variant="h6">{t('templates.results', { count })}</Text>
            <>
              <FilterPills
                label="templates.filters.title"
                options={DIFFICULTY_FILTERS}
                value={difficulty}
                onChange={handleClickDifficulty}
              />
              <SelectField
                label="templates.sort.title"
                value={sortBy}
                options={SORT_OPTIONS}
                onChange={handleSort}
              />
            </>
          </FiltersBar>
          <div className="template-list">
            <ProjectCard
              data-testid="templates-page-new-scene-button"
              title={t('templates.new_scene.title')}
              description={t('templates.new_scene.description')}
              imageUrl={NewScenePng}
              width={320}
              height={320}
              onClick={handleClickTemplate()}
            />
            {sortTemplatesBy(templates, sortBy).map(template => (
              <ProjectCard
                key={template.id}
                title={template.title}
                description={template.description}
                imageUrl={template.imageUrl}
                videoUrl={template.videoUrl}
                action={{
                  icon: <CodeIcon fontSize="inherit" />,
                  label: t('templates.actions.code'),
                  onClick: handleViewCode(template),
                }}
                width={320}
                height={320}
                onClick={handleClickTemplate(template.repo)}
              />
            ))}
          </div>
        </TutorialsWrapper>
      </Container>
      {openModal?.type === 'create-project' && (
        <CreateProject
          open
          initialValue={openModal.payload}
          onClose={() => setOpenModal(undefined)}
          onSubmit={value => handleCreateProject({ ...openModal.payload, ...value })}
        />
      )}
    </main>
  );
}
