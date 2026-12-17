import { useNavigate } from 'react-router';
import Text from '/@/atoms/Text';

import { SortBy } from '/shared/types/projects';
import { t } from '/@/modules/store/translation/utils';
import { useWorkspace } from '/@/hooks/useWorkspace';

import Button from '/@/atoms/Button';
import { Column } from '../Column';
import { FiltersBar, SelectField, type FilterOption } from '../FiltersBar';
import { Row } from '../Row';
import { Projects } from './Projects';
import type { Props } from './types';

import './styles.css';

const SORT_OPTIONS: FilterOption<SortBy>[] = [
  { value: SortBy.NEWEST, label: 'scene_list.sort.newest' },
  { value: SortBy.NAME, label: 'scene_list.sort.name' },
  { value: SortBy.SIZE, label: 'scene_list.sort.size' },
];

export function SceneList({ projects, sortBy, onSort }: Props) {
  const { importProject } = useWorkspace();
  const navigate = useNavigate();

  return (
    <div className="SceneList">
      <Column className="projects-menu">
        <Row>
          <Text variant="h3">{t('scene_list.my_scenes')}</Text>
          <Row className="actions">
            <Button
              variant="text"
              className="hub-button hub-button--secondary action-button import-button"
              startIcon={<i className="icon import-icon" />}
              data-testid="scene-list-import-button"
              onClick={importProject}
            >
              {t('scene_list.import_scene')}
            </Button>
            <Button
              variant="text"
              className="hub-button hub-button--primary action-button templates-button"
              startIcon={<i className="icon template-icon" />}
              data-testid="scene-list-templates-button"
              onClick={() => navigate('/templates')}
            >
              {t('scene_list.templates')}
            </Button>
          </Row>
        </Row>
        {projects.length > 0 ? (
          <FiltersBar>
            <Text variant="h6">{t('scene_list.results', { count: projects.length })}</Text>
            <SelectField
              label="scene_list.sort_by"
              value={sortBy}
              options={SORT_OPTIONS}
              onChange={onSort}
            />
          </FiltersBar>
        ) : null}
      </Column>
      <div className="list">
        <Projects projects={projects} />
      </div>
    </div>
  );
}
