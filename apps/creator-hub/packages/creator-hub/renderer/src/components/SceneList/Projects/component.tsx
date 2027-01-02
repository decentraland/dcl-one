import { useCallback, useMemo, useState } from 'react';
import { useNavigate } from 'react-router';

import type { Project } from '/shared/types/projects';

import { t } from '/@/modules/store/translation/utils';
import { useDeploy } from '/@/hooks/useDeploy';
import { useWorkspace } from '/@/hooks/useWorkspace';
import { addBase64ImagePrefix } from '/@/modules/image';
import type { Option } from '/@/components/Dropdown/types';

import { ContentCardGrid } from '../../ContentCard';
import { EmptyState, InlineLink } from '../../ManagePage/EmptyState';
import { DeleteProject } from '../../Modals/DeleteProject';
import { DeploymentHistory } from '../../Modals/DeploymentHistory';
import { RenameFolder } from '../../Modals/RenameFolder';
import { ProjectCard } from '../../ProjectCard';

import type { Props } from './types';

export function Projects({ projects }: Props) {
  const navigate = useNavigate();

  if (!projects.length) return <NoScenes />;

  return (
    <ContentCardGrid>
      <div
        className="new-scene"
        data-testid="scene-list-new-scene-tile"
        onClick={() => navigate('/templates')}
      ></div>
      {projects.map(project => (
        <Project
          key={project.path}
          project={project}
        />
      ))}
    </ContentCardGrid>
  );
}

function Project({ project }: { project: Project }) {
  const { getDeployment, getDeploymentHistory } = useDeploy();
  const { runProject, duplicateProject, deleteProject, openFolder, renameProject } = useWorkspace();
  const [openDeleteModal, setOpenDeleteModal] = useState(false);
  const [openHistoryModal, setOpenHistoryModal] = useState(false);
  const [openRenameModal, setOpenRenameModal] = useState(false);

  const deployment = getDeployment(project.path);
  const history = getDeploymentHistory(project.path);
  const hasDeployments = !!deployment || history.length > 0;
  const parcels = project.scene.parcels.length;

  const handleClick = useCallback(() => {
    runProject(project);
  }, [project, runProject]);

  const handleDuplicateProject = useCallback(() => {
    duplicateProject(project);
  }, [project, duplicateProject]);

  const handleOpenFolder = useCallback(() => {
    openFolder(project.path);
  }, [project, openFolder]);

  const handleOpenRenameModal = useCallback(() => {
    setOpenRenameModal(true);
  }, []);

  const handleCloseRenameModal = useCallback(() => {
    setOpenRenameModal(false);
  }, []);

  const handleRenameProject = useCallback(
    (_p: Project, newName: string) => renameProject(project, newName),
    [project, renameProject],
  );

  const handleOpenDeleteModal = useCallback(() => {
    setOpenDeleteModal(true);
  }, []);

  const handleCloseDeleteModal = useCallback(() => {
    setOpenDeleteModal(false);
  }, []);

  const handleOpenHistoryModal = useCallback(() => {
    setOpenHistoryModal(true);
  }, []);

  const handleCloseHistoryModal = useCallback(() => {
    setOpenHistoryModal(false);
  }, []);

  const handleDeleteProject = useCallback(
    (_p: Project, shouldDeleteFiles: boolean) => {
      deleteProject(project, shouldDeleteFiles);
      handleCloseDeleteModal();
    },
    [project, deleteProject, handleCloseDeleteModal],
  );

  const dropdownOptions = useMemo(() => {
    const options: Option[] = [
      {
        text: t('scene_list.project_actions.duplicate_project'),
        handler: handleDuplicateProject,
      },
      {
        text: t('scene_list.project_actions.open_folder'),
        handler: handleOpenFolder,
      },
      {
        text: t('scene_list.project_actions.rename_folder'),
        handler: handleOpenRenameModal,
      },
    ];

    options.push({
      text: t('scene_list.project_actions.view_deployments'),
      handler: handleOpenHistoryModal,
      disabled: !hasDeployments,
    });

    options.push({
      text: t('scene_list.project_actions.delete_project'),
      handler: handleOpenDeleteModal,
    });

    return options;
  }, [
    hasDeployments,
    handleDuplicateProject,
    handleOpenFolder,
    handleOpenRenameModal,
    handleOpenHistoryModal,
    handleOpenDeleteModal,
  ]);

  const thumbnailUrl = project.thumbnail ? addBase64ImagePrefix(project.thumbnail) : undefined;
  const content = (
    <>
      <i className="icon" /> {t('scene_list.parcel_count', { parcels })}
    </>
  );

  const publishedAt = useMemo(() => {
    if (deployment?.status === 'complete') return deployment?.lastUpdated;
    return project.publishedAt;
  }, [deployment, project.publishedAt]);

  return (
    <>
      <ProjectCard
        data-testid="scene-list-project-card"
        title={project.title}
        imageUrl={thumbnailUrl}
        dropdownOptions={dropdownOptions}
        content={content}
        publishedAt={publishedAt}
        status={project.status}
        onClick={handleClick}
      />
      <DeleteProject
        open={openDeleteModal}
        project={project}
        onClose={handleCloseDeleteModal}
        onSubmit={handleDeleteProject}
      />
      <DeploymentHistory
        open={openHistoryModal}
        projectPath={project.path}
        onClose={handleCloseHistoryModal}
      />
      <RenameFolder
        open={openRenameModal}
        project={project}
        onClose={handleCloseRenameModal}
        onSubmit={handleRenameProject}
      />
    </>
  );
}

function NoScenesAnchor(content: string) {
  return (
    <InlineLink href="https://docs.decentraland.org/creator/scenes-sdk7/getting-started/sdk-101">
      {content}
    </InlineLink>
  );
}

function NoScenes() {
  const navigate = useNavigate();

  return (
    <EmptyState
      icon="world"
      title={t('scene_list.no_scenes.title')}
      description={t('scene_list.no_scenes.description', { a: NoScenesAnchor })}
      action={{
        label: t('scene_list.no_scenes.action'),
        variant: 'primary',
        onClick: () => navigate('/templates'),
        testId: 'scene-list-new-scene-button',
      }}
    />
  );
}
