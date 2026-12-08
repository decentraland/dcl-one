import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useNavigate } from 'react-router';
import {
  ArrowBackIosIcon,
  PlayCircleIcon,
  CodeIcon,
  SpeedOutlinedIcon,
  PublicIcon,
  RefreshIcon,
} from '/@/atoms/icons-material';
import IconButton from '/@/atoms/IconButton';
import Spinner from '/@/atoms/Spinner';
import { Tooltip } from '@dcl/one-ui';

import { isClientNotInstalledError } from '/shared/types/client';
import { isProjectError } from '/shared/types/projects';
import { RENDERER } from '/shared/types/settings';
import { isWorkspaceError } from '/shared/types/workspace';

import { t } from '/@/modules/store/translation/utils';
import { captureViewportFallback, initRpc } from '/@/modules/rpc';
import { resizeImage } from '/@/modules/image';
import { actions as aiActions } from '/@/modules/store/ai';
import { config } from '/@/config';
import { useEditor } from '/@/hooks/useEditor';
import { useSettings } from '/@/hooks/useSettings';
import { IS_NON_PRODUCTION_BUILD } from '/@/modules/buildMode';
import { useWorkspace } from '/@/hooks/useWorkspace';
import { useSceneCustomCode } from '/@/hooks/useSceneCustomCode';
import { useDeploy } from '/@/hooks/useDeploy';
import { useConnectionStatus } from '/@/hooks/useConnectionStatus';
import { useBevyBuildForwarding } from '/@/hooks/useBevyBuildForwarding';
import { useBevyRealmRestart } from '/@/hooks/useBevyRealmRestart';
import { useProjectAssetWatch } from '/@/hooks/useProjectAssetWatch';
import { useSceneSaveStatus } from '/@/hooks/useSceneSaveStatus';
import { useSceneMcpDiscovery } from '/@/hooks/useSceneMcpDiscovery';
import { useSceneOpBridge } from '/@/hooks/useSceneOpBridge';
import { useDebugLogForwarding } from '/@/hooks/useDebugLogForwarding';
import { useConsoleSession } from '/@/hooks/useConsoleSession';
import { useMobileDebugForwarding } from '/@/hooks/useMobileDebugForwarding';
import { usePreviewCleanup } from '/@/hooks/usePreviewCleanup';
import { ConnectionStatus } from '/@/lib/connection';
import { getProjectWorldName } from '/@/lib/project-world';

import EditorPng from '/assets/images/editor.png';

import { ai, analytics, editor as editorApi } from '#preload';
import { useDispatch, useSelector } from '#store';
import { useFeatureFlags } from '/@/hooks/useFeatureFlags';
import { useAiSession } from '/@/hooks/useAiSession';
import { useSessionRecorder } from '/@/hooks/useSessionRecorder';
import { actions as snackbarActions } from '/@/modules/store/snackbar';
import { actions as optimizerActions } from '/@/modules/store/optimizer';
import {
  createCustomNotification,
  createGenericNotification,
} from '/@/modules/store/snackbar/utils';
import Button from '/@/atoms/Button';
import { Header } from '../Header';
import { Row } from '../Row';
import { SplitButton } from '../SplitButton';
import { ConnectionStatusIndicator } from '../ConnectionStatusIndicator';
import { MobileQRCode } from '../Modals/MobileQRCode';
import { AssistantIcon } from '../Icons';
import { AiChatPanel } from '../AiChatPanel';
import { RecordButton, RecordingConsentModal } from '../SessionRecorder';
import { DetachedPlaceholder } from '../AiChatPanel/DetachedPlaceholder';
import { OptimizeModal } from '../OptimizeModal';
import type { SplitButtonHandle } from '../SplitButton';
import { DeployModal } from './DeployModal';
import { SaveStatus } from './SaveStatus';
import { PreviewOptions, PublishOptions } from './MenuOptions';
import { getPublishButtonText, getPublishOptions } from './utils';
import { buildInspectorUrl } from './inspectorUrl';

import type { ModalType, ModalState } from './DeployModal';
import type { PreviewOptionsProps } from './MenuOptions';

import './styles.css';

function Loader({ size = 40, color = 'primary' }: { size?: number; color?: string }) {
  return (
    <Spinner
      ring="wide"
      role="progressbar"
      size={size}
      color={color}
    />
  );
}

const AI_PANEL_WIDTH_KEY = 'creator-hub:ai-panel-width';
const AI_PANEL_MIN = 320;
const AI_PANEL_DEFAULT = 360;
const AI_PANEL_IFRAME_MIN = 360;

function clampAiPanelWidth(px: number): number {
  const max = Math.max(AI_PANEL_MIN, window.innerWidth - AI_PANEL_IFRAME_MIN);
  return Math.min(Math.max(px, AI_PANEL_MIN), max);
}
function readAiPanelWidth(): number {
  try {
    const raw = localStorage.getItem(AI_PANEL_WIDTH_KEY);
    const n = raw === null ? NaN : Number(raw);
    return Number.isFinite(n) ? clampAiPanelWidth(n) : AI_PANEL_DEFAULT;
  } catch {
    return AI_PANEL_DEFAULT;
  }
}

function realmServerStoppedId(path: string): string {
  return `realm-server-stopped:${path}`;
}

function realmRestartId(path: string): string {
  return `realm-restart:${path}`;
}

// The Bevy realm launches `sdk-commands start --no-client --data-layer`; an old
// scene's local `@dcl/sdk-commands` predates those flags and fails with a raw CLI
// usage dump (e.g. "unknown or unexpected option: --no-client"). Detect that so we
// can show a clear "update dependencies" message instead of the dump (#1457).
// Require BOTH the option-rejection phrasing AND one of our flags — matching a bare
// "--data-layer"/"--no-client" mention would misfire on an unrelated build error that
// merely prints the flag as text.
function isOutdatedDepsError(message: string): boolean {
  const rejectsOption = /(?:unknown|unexpected|unrecognized|invalid)[^\n]{0,40}option/i.test(
    message,
  );
  const namesBevyFlag = /--(?:no-client|data-layer)/i.test(message);
  return rejectsOption && namesBevyFlag;
}

export function EditorPage() {
  const dispatch = useDispatch();
  const navigate = useNavigate();
  const {
    error,
    project,
    refreshProject,
    saveAndGetThumbnail,
    inspectorPort,
    openPreview,
    openCode,
    updateScene,
    loadingPreview,
    loadingPublish,
    isInstallingProject,
    killPreview,
    leaveProject,
    publishScene,
    getMobileQR,
    supportsMultiInstance,
    supportsMcp,
    supportsUiDesigner,
    supportsBevyRenderer,
    isPreviewRunning,
    startBevyRealm,
    killBevyRealm,
  } = useEditor();
  const { settings, updateAppSettings } = useSettings();
  const { updatePackages } = useWorkspace();
  const { flags: featureFlags } = useFeatureFlags();
  const aiChatEnabled = settings.aiAssistant;
  const { executeDeployment, getDeployment } = useDeploy();
  const deployment = project ? getDeployment(project.path) : undefined;

  const isDeploying = loadingPublish || deployment?.status === 'pending';

  const publishButtonText = useMemo(
    () => getPublishButtonText({ loadingPublish, deployment }),
    [loadingPublish, deployment],
  );

  const userId = useSelector(state => state.analytics.userId);
  const { detectCustomCode, isLoading: isDetectingCustomCode } = useSceneCustomCode(project);
  const { status } = useConnectionStatus();
  const iframeRef = useRef<ReturnType<typeof initRpc>>();
  const handleClearAiSelection = useCallback(() => {
    void iframeRef.current?.scene.clearSelection().catch(() => undefined);
    dispatch(aiActions.setSelection([]));
  }, [dispatch]);
  const [aiOpen, setAiOpen] = useState(false);
  const [inspectorReadyNonce, setInspectorReadyNonce] = useState(0);
  const recorder = useSessionRecorder({
    enabled: aiChatEnabled,
    project,
    rpcRef: iframeRef,
    inspectorReadyNonce,
    onFinished: () => setAiOpen(true),
  });
  const {
    detachedOpen: aiDetached,
    openDetached: openAiWindow,
    closeDetached: closeAiWindow,
  } = useAiSession(aiChatEnabled, project?.path, {
    onClearSelection: handleClearAiSelection,
    onCloseAssistant: () => setAiOpen(false),
    onToggleRecording: recorder.press,
    onCancelRecording: recorder.cancel,
    onSendRecording: recorder.send,
  });
  const aiDraftPrompt = useSelector(state => state.ai.draftPrompt);
  const [modalState, setModalState] = useState<ModalState>({ type: undefined });
  const [aiPanelWidth, setAiPanelWidth] = useState(readAiPanelWidth);
  const [aiResizing, setAiResizing] = useState(false);
  const [mobileQRData, setMobileQRData] = useState<{ url: string; qr: string } | null>(null);
  const previewSplitButtonRef = useRef<SplitButtonHandle>(null);
  const wantsBevy = settings.renderer === RENDERER.BEVY;
  const useBevy = wantsBevy && supportsBevyRenderer === true;
  const rendererPending = wantsBevy && supportsBevyRenderer === null;
  const [bevyRealm, setBevyRealm] = useState<{ url: string; wsUrl: string } | null>(null);
  const [realmGaveUp, setRealmGaveUp] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [loadTimedOut, setLoadTimedOut] = useState(false);
  // A "Reload scene from disk" or a renderer switch reloads the inspector iframe in place.
  // The iframe paints black until its content boots (a long wait under Bevy, #1652), so we
  // cover it with the loader until the inspector reports its scene RPC server ready again.
  const [isReloadingInspector, setIsReloadingInspector] = useState(false);
  const [reloadTimedOut, setReloadTimedOut] = useState(false);
  const [iframeReloadKey, setIframeReloadKey] = useState(0);

  const isOffline = status === ConnectionStatus.OFFLINE;
  const showDebugPanel = settings.previewOptions.debugger;

  const { detachedOpen: consoleDetached } = useConsoleSession(showDebugPanel, isPreviewRunning);
  useDebugLogForwarding(
    iframeRef,
    isPreviewRunning,
    showDebugPanel,
    project?.path,
    consoleDetached,
    inspectorReadyNonce,
  );
  useMobileDebugForwarding(iframeRef, isPreviewRunning, project?.path, inspectorReadyNonce);
  useBevyBuildForwarding(iframeRef, useBevy ? project?.path : undefined);
  const realmPath = useBevy ? project?.path : undefined;
  const closeRealmServerStopped = useCallback(() => {
    if (realmPath) dispatch(snackbarActions.removeSnackbar(realmServerStoppedId(realmPath)));
  }, [realmPath, dispatch]);
  useEffect(() => closeRealmServerStopped, [closeRealmServerStopped]);
  useBevyRealmRestart(realmPath, {
    onStopped: ({ path, cause, restartInMs, unavailable }) => {
      if (unavailable) {
        dispatch(
          snackbarActions.pushSnackbar(
            createGenericNotification('warning', t('editor.realm_server_unavailable'), {
              requestId: `realm-server-unavailable:${path}`,
            }),
          ),
        );
      } else if (restartInMs !== null) {
        const message =
          cause === 'server'
            ? t('editor.realm_server_restarting')
            : cause === 'restart'
              ? t('editor.realm_restart_failed')
              : t('editor.realm_restarted');
        dispatch(
          snackbarActions.pushSnackbar(
            createGenericNotification('warning', message, { requestId: realmRestartId(path) }),
          ),
        );
        if (cause !== 'server') setBevyRealm(null);
      } else if (cause === 'server') {
        dispatch(snackbarActions.removeSnackbar(realmRestartId(path)));
        dispatch(
          snackbarActions.pushSnackbar(
            createCustomNotification(
              { type: 'realm-server-stopped', path },
              { duration: 0, requestId: realmServerStoppedId(path) },
            ),
          ),
        );
      } else {
        dispatch(snackbarActions.removeSnackbar(realmRestartId(path)));
        setBevyRealm(null);
        setRealmGaveUp(true);
        setLoadError(t('editor.loading.failed.data_layer_crashed'));
      }
    },
    onRestarting: () => {
      closeRealmServerStopped();
      setBevyRealm(null);
    },
    onRestarted: realm => {
      closeRealmServerStopped();
      setRealmGaveUp(false);
      setLoadError(null);
      setBevyRealm(realm);
    },
  });
  useProjectAssetWatch(iframeRef, project?.path);
  const { status: saveStatus, markEdited: markSceneEdited } = useSceneSaveStatus(project?.path);
  useSceneMcpDiscovery(project?.path);

  const handleIframeRef = useCallback(
    (e: React.SyntheticEvent<HTMLIFrameElement, Event>) => {
      const iframe = e.currentTarget;
      if (project) {
        if (iframeRef.current) {
          iframeRef.current.dispose();
          iframeRef.current = undefined;
        }
        const rpc = initRpc(iframe, project, {
          writeFile: updateScene,
          onSceneEdited: markSceneEdited,
          onReady: ({ scene }) => {
            void scene.setFeatureFlags(featureFlags).catch(console.error);
            setInspectorReadyNonce(nonce => nonce + 1);
          },
        });
        iframeRef.current = rpc;
      }
    },
    [project, updateScene, featureFlags, markSceneEdited],
  );

  const handleRefresh = useCallback(async () => {
    const rpc = iframeRef.current;
    if (!rpc) return;
    const { iframe } = rpc;
    const { src } = iframe;
    setIsReloadingInspector(true);
    setReloadTimedOut(false);
    rpc.dispose();
    iframeRef.current = undefined;
    const path = project?.path;
    if (useBevy && path) {
      const realm = await editorApi.ensureBevyRealm(path).catch(() => null);
      if (!realm || realm.url !== bevyRealm?.url) return;
    }
    iframe.src = src;
  }, [useBevy, project?.path, bevyRealm?.url]);

  const handleRetryRealm = useCallback(() => {
    const path = project?.path;
    if (!path) return;
    setRealmGaveUp(false);
    setLoadError(null);
    editorApi.ensureBevyRealm(path).catch(() => {});
  }, [project?.path]);

  const handleRetryReload = useCallback(() => {
    setReloadTimedOut(false);
    setIsReloadingInspector(true);
    const rpc = iframeRef.current;
    if (rpc) {
      rpc.dispose();
      iframeRef.current = undefined;
    }
    setIframeReloadKey(key => key + 1);
  }, []);

  const prevUseBevyRef = useRef(useBevy);
  useEffect(() => {
    if (prevUseBevyRef.current === useBevy) return;
    prevUseBevyRef.current = useBevy;
    if (rendererPending) return;
    setIsReloadingInspector(true);
    setReloadTimedOut(false);
  }, [useBevy, rendererPending]);

  const openedPath = project?.path;
  useEffect(() => {
    if (!openedPath || !wantsBevy || supportsBevyRenderer !== false) return;
    const id = `bevy-unsupported-sdk:${openedPath}`;
    dispatch(
      snackbarActions.pushSnackbar(
        createGenericNotification('info', t('editor.bevy_unsupported_sdk'), {
          requestId: id,
          duration: 0,
        }),
      ),
    );
    return () => {
      dispatch(snackbarActions.removeSnackbar(id));
    };
  }, [openedPath, wantsBevy, supportsBevyRenderer, dispatch]);

  useEffect(() => {
    if (inspectorReadyNonce > 0) setIsReloadingInspector(false);
  }, [inspectorReadyNonce]);

  useEffect(() => {
    if (!isReloadingInspector) {
      setReloadTimedOut(false);
      return;
    }
    const timer = setTimeout(() => setReloadTimedOut(true), 45_000);
    return () => clearTimeout(timer);
  }, [isReloadingInspector]);

  useEffect(() => {
    const rpc = iframeRef.current;
    if (rpc) {
      void rpc.scene.setFeatureFlags(featureFlags).catch(console.error);
    }
  }, [featureFlags]);

  // Answer the `editor_screenshot` tool (in-app assistant or an outside agent): main asks the renderer to capture
  // the viewport (only the renderer can reach the inspector iframe). Babylon renders its own
  // canvas via the scene RPC. That path returns null under Bevy (its wgpu canvas can't be
  // read via toDataURL, and the engine's /screenshot command may be unavailable), so fall
  // back to a compositor capture of just the viewport region: ask the inspector where the
  // viewport is inside its (cross-origin) iframe, offset by the iframe's position in this
  // window, and capturePage that rect in main — then downscale to the requested size (#1526).
  useEffect(() => {
    const { cleanup } = ai.onScreenshotRequest(async req => {
      const rpc = iframeRef.current;
      let dataUrl: string | null = null;
      try {
        if (rpc) dataUrl = await rpc.scene.takeScreenshot(req.width, req.height);
      } catch {
        dataUrl = null;
      }
      if (dataUrl === null && rpc) {
        const raw = await captureViewportFallback(rpc.iframe, rpc.scene);
        dataUrl = raw !== null ? await resizeImage(raw, req.width, req.height) : null;
      }
      ai.screenshotResult(req.id, dataUrl);
    });
    return cleanup;
  }, []);

  useSceneOpBridge(iframeRef);

  useEffect(() => {
    dispatch(aiActions.setChatVisible(aiOpen || aiDetached));
  }, [aiOpen, aiDetached, dispatch]);

  useEffect(() => {
    if (!aiOpen && !aiDetached) {
      dispatch(aiActions.setSelection([]));
      return;
    }
    let cancelled = false;
    const poll = async () => {
      const rpc = iframeRef.current;
      if (!rpc) return;
      try {
        const { selected } = await rpc.scene.getSelection();
        if (!cancelled) dispatch(aiActions.setSelection(selected));
      } catch {
        /* Bevy renderer, or a transient miss — leave the last known selection */
      }
    };
    void poll();
    const timer = setInterval(poll, 2000);
    return () => {
      cancelled = true;
      clearInterval(timer);
    };
  }, [aiOpen, aiDetached, dispatch]);

  useEffect(() => {
    if (isWorkspaceError(error, 'PROJECT_NOT_FOUND') || isProjectError(error)) {
      navigate('/scenes');
    }

    return () => {
      const rpc = iframeRef.current;
      if (rpc) {
        rpc.dispose();
        iframeRef.current = undefined;
      }
    };
  }, [error]);

  const projectPath = project?.path;
  usePreviewCleanup(projectPath);

  useEffect(() => {
    if (!aiOpen || projectPath === undefined) return;
    void analytics
      .getProjectId(projectPath)
      .then(project_id => analytics.track('AI Chat Opened', { project_id }));
  }, [aiOpen, projectPath]);

  useEffect(() => {
    if (aiDraftPrompt !== null && aiChatEnabled) setAiOpen(true);
  }, [aiDraftPrompt?.nonce, aiChatEnabled]);

  useEffect(() => {
    setRealmGaveUp(false);
    if (!projectPath || !useBevy) {
      setBevyRealm(null);
      return;
    }
    // Wait for dependency install to finish before starting the realm. On a
    // freshly created scene CH installs deps, then this effect fires — starting
    // `sdk-commands start` while node_modules is still being written fails with
    // "Could not find package.json for module @dcl/sdk-commands". Gating on
    // isInstallingProject (in the deps below) re-runs this once install completes,
    // and keeps the loader spinning (not the error screen) meanwhile.
    if (isInstallingProject) {
      setBevyRealm(null);
      return;
    }
    let cancelled = false;
    setLoadError(null);
    setLoadTimedOut(false);
    void startBevyRealm(projectPath)
      .then(realm => {
        if (!cancelled) setBevyRealm(realm ?? null);
      })
      .catch(error => {
        console.error('[Bevy] Failed to start realm:', error);
        if (!cancelled) {
          setBevyRealm(null);
          setLoadError(error instanceof Error ? error.message : String(error));
        }
      });
    return () => {
      cancelled = true;
      void killBevyRealm(projectPath);
    };
  }, [projectPath, useBevy, isInstallingProject, startBevyRealm, killBevyRealm]);

  useEffect(() => {
    if (!projectPath || !useBevy) return;
    return () => {
      void killBevyRealm(projectPath);
    };
  }, [projectPath, useBevy, killBevyRealm]);

  const isReady =
    !!project && inspectorPort > 0 && !rendererPending && (!useBevy || bevyRealm !== null);

  // A load timeout backstop: even if the realm "starts", a broken scene can leave
  // the editor never becoming ready. After a grace period on the loader, offer the
  // same escape hatch (Back + Open code) rather than an infinite spinner. Don't run
  // the timer while deps are still installing — a fresh scene's npm install can
  // exceed the grace period and isn't a load failure.
  useEffect(() => {
    if (isReady || loadError || isInstallingProject) {
      setLoadTimedOut(false);
      return;
    }
    const timer = setTimeout(() => setLoadTimedOut(true), 45_000);
    return () => clearTimeout(timer);
  }, [isReady, loadError, isInstallingProject, projectPath, useBevy]);

  const openModal = useCallback((type: ModalType, initialStep?: ModalState['initialStep']) => {
    setModalState({ type, initialStep });
  }, []);

  const handleOpenPreviewWithErrorHandling = useCallback(async () => {
    try {
      await openPreview(settings.previewOptions);
    } catch (error: any) {
      if (isClientNotInstalledError(error)) {
        setModalState({ type: 'install-client' });
      }
    }
  }, [openPreview, settings.previewOptions]);

  // The "code elements may only become visible once running" warning describes a
  // Babylon limitation: it renders only the composite, so code-created entities are
  // invisible until the scene runs. The Bevy editor runs the scene while editing and
  // already shows them, so the warning would be false there.
  const handleActionWithWarningCheck = useCallback(
    async (action: () => void | Promise<void>) => {
      if (!settings.previewOptions.showWarnings || useBevy) {
        await action();
        return;
      }

      const hasCustomCode = await detectCustomCode();

      if (hasCustomCode) {
        setModalState({
          type: 'warning',
          onContinue: action,
        });
        return;
      }

      await action();
    },
    [settings.previewOptions.showWarnings, useBevy, detectCustomCode],
  );

  const handleBack = useCallback(async () => {
    const rpc = iframeRef.current;
    // Refresh the project (saves + regenerates the thumbnail) on the way out, but
    // never let it block navigation. The thumbnail is a screenshot over the scene
    // RPC — Babylon captures its canvas, Bevy captures via its engine's
    // `/screenshot` command; both are timeout-bounded and non-fatal, so a throw
    // or stall can't wedge Back.
    if (rpc) {
      try {
        await refreshProject(rpc);
      } catch (error) {
        console.error('[Editor] refreshProject on back failed:', error);
      }
    }
    killPreview();
    leaveProject();
    navigate('/scenes');
  }, [navigate, refreshProject, killPreview, leaveProject]);

  const handleUpdateDependencies = useCallback(() => {
    if (!project) return;
    setLoadError(null);
    updatePackages(project);
  }, [project, updatePackages]);

  const handleOpenPublishModal = useCallback(async () => {
    await handleActionWithWarningCheck(() => openModal('publish'));
  }, [handleActionWithWarningCheck, openModal]);

  const handleCloseModal = useCallback(
    async (continued: boolean = false) => {
      setModalState({ type: undefined });
      if (continued && modalState.onContinue) {
        await modalState.onContinue();
      }
    },
    [modalState],
  );

  const handleChangePreviewOptions = useCallback(
    (options: PreviewOptionsProps['options']) => {
      updateAppSettings({ ...settings, previewOptions: options });
    },
    [settings, updateAppSettings],
  );

  const handleShowMobileQR = useCallback(async () => {
    if (!project) return;

    previewSplitButtonRef.current?.close();

    try {
      const data = await getMobileQR(settings.previewOptions);
      if (data) {
        setMobileQRData(data);
      }
    } catch (error: unknown) {
      dispatch(
        snackbarActions.pushSnackbar(
          createGenericNotification('error', t('snackbar.generic.mobile_qr_failed')),
        ),
      );
    }
  }, [project, getMobileQR, settings.previewOptions, dispatch]);

  const handleCloseMobileQR = useCallback(() => {
    setMobileQRData(null);
  }, []);

  const handleOpenPreview = useCallback(async () => {
    await handleActionWithWarningCheck(handleOpenPreviewWithErrorHandling);
  }, [handleActionWithWarningCheck, handleOpenPreviewWithErrorHandling]);

  const saveThumbnailIfSupported = useCallback(() => {
    const rpc = iframeRef.current;
    if (rpc) saveAndGetThumbnail(rpc);
  }, [saveAndGetThumbnail]);

  const handlePublishScene = useCallback(async () => {
    saveThumbnailIfSupported();
    await handleOpenPublishModal();
  }, [saveThumbnailIfSupported, handleOpenPublishModal]);

  const handleDeployWorld = useCallback(async () => {
    if (!project) return;
    saveThumbnailIfSupported();
    try {
      const worldName = getProjectWorldName(project);
      await publishScene({
        targetContent: config.get('WORLDS_CONTENT_SERVER_URL'),
        ...(worldName && {
          sceneUpdates: { worldConfiguration: { ...project.worldConfiguration, name: worldName } },
        }),
      });
      executeDeployment(project.path);
    } catch {
      openModal('publish', 'deploy');
    }
  }, [project, saveThumbnailIfSupported, publishScene, executeDeployment, openModal]);

  const handleDeployLand = useCallback(async () => {
    if (!project) return;
    saveThumbnailIfSupported();
    try {
      await publishScene({ target: config.get('PEER_URL') });
      executeDeployment(project.path);
    } catch {
      openModal('publish', 'deploy');
    }
  }, [project, saveThumbnailIfSupported, publishScene, executeDeployment, openModal]);

  const publishOptions = useMemo(
    () =>
      getPublishOptions({
        project,
        isDeploying,
        actions: {
          onPublishScene: handlePublishScene,
          onDeployWorld: handleDeployWorld,
          onDeployLand: handleDeployLand,
        },
      }),
    [project, isDeploying, handlePublishScene, handleDeployWorld, handleDeployLand],
  );

  const iframeUrl = buildInspectorUrl({
    inspectorPort,
    useBevy,
    supportsUiDesigner,
    bevyRealm,
    project,
    userId,
    // Dev/QA only: never honor the dev-CDN toggle in a production release.
    useDevAssetCatalog: IS_NON_PRODUCTION_BUILD && !!settings.useDevAssetCatalog,
  });

  const startAiResize = useCallback((e: React.MouseEvent) => {
    e.preventDefault();
    setAiResizing(true);
    const onMove = (ev: MouseEvent) =>
      setAiPanelWidth(clampAiPanelWidth(window.innerWidth - ev.clientX));
    const onUp = () => {
      window.removeEventListener('mousemove', onMove);
      window.removeEventListener('mouseup', onUp);
      setAiResizing(false);
      setAiPanelWidth(w => {
        try {
          localStorage.setItem(AI_PANEL_WIDTH_KEY, String(w));
        } catch {
          /* storage unavailable — non-fatal */
        }
        return w;
      });
    };
    window.addEventListener('mousemove', onMove);
    window.addEventListener('mouseup', onUp);
  }, []);

  const renderLoading = () => {
    const stuck = loadError !== null || loadTimedOut;
    if (stuck) {
      const outdatedDeps = loadError !== null && isOutdatedDepsError(loadError);
      return (
        <div className="loading loading-error">
          <img src={EditorPng} />
          <div className="loading-error-title">{t('editor.loading.failed.title')}</div>
          <div className="loading-error-message">
            {outdatedDeps
              ? t('editor.loading.failed.outdated_deps')
              : (loadError ?? t('editor.loading.failed.timeout'))}
          </div>
          <Row>
            <Button
              variant="text"
              className="hub-button hub-button--secondary"
              startIcon={<ArrowBackIosIcon />}
              onClick={handleBack}
            >
              {t('editor.loading.failed.back')}
            </Button>
            {realmGaveUp && (
              <Button
                variant="text"
                className="hub-button hub-button--primary"
                startIcon={<RefreshIcon />}
                onClick={handleRetryRealm}
              >
                {t('editor.loading.failed.retry')}
              </Button>
            )}
            {outdatedDeps ? (
              <Button
                variant="text"
                className="hub-button hub-button--primary"
                startIcon={<RefreshIcon />}
                onClick={handleUpdateDependencies}
              >
                {t('editor.loading.failed.update_deps')}
              </Button>
            ) : (
              <Button
                variant="text"
                className="hub-button hub-button--secondary"
                startIcon={<CodeIcon />}
                onClick={openCode}
              >
                {t('editor.header.actions.code')}
              </Button>
            )}
          </Row>
        </div>
      );
    }
    return (
      <div className="loading">
        <img src={EditorPng} />
        <Row>
          <Loader />
          {/* Tell the user WHY the load is taking longer when we're installing a
              scene's dependencies (e.g. opening a scene whose node_modules was
              deleted, #1425) — otherwise a long npm install looks like a hang. */}
          {isInstallingProject ? t('editor.loading.installing') : t('editor.loading.title')}
        </Row>
      </div>
    );
  };

  const previewIcon = loadingPreview ? (
    <Loader
      size={20}
      color="inherit"
    />
  ) : (
    <PlayCircleIcon />
  );

  return (
    <main
      className="Editor"
      data-testid="editor-page"
    >
      {!isReady ? (
        renderLoading()
      ) : (
        <>
          <Header hideUserMenu>
            <>
              <div
                className="back"
                data-testid="editor-page-back-button"
                onClick={handleBack}
              >
                <ArrowBackIosIcon />
              </div>
              <div className="title">{project.title}</div>
              <SaveStatus status={saveStatus} />
              <Tooltip
                label={t('editor.header.actions.refresh')}
                side="bottom"
                portal
                className="refresh-tip"
              >
                <div
                  className="refresh"
                  onClick={handleRefresh}
                  aria-label="refresh-inspector"
                >
                  <RefreshIcon />
                </div>
              </Tooltip>
            </>
            <div className="actions">
              {/* The Record button lives in the assistant panel. With the panel closed, a
                  running recording keeps a visible control up here. */}
              {aiChatEnabled && !aiOpen && recorder.status !== 'idle' && (
                <RecordButton
                  status={recorder.status}
                  startedAt={recorder.startedAt}
                  micLabel={recorder.micLabel}
                  tools={recorder.tools}
                  onClick={recorder.press}
                />
              )}
              {aiChatEnabled && (
                <Tooltip
                  label={aiOpen ? t('editor.ai.close') : t('editor.ai.open')}
                  side="bottom"
                  portal
                >
                  <IconButton
                    className={`ai-toggle${aiOpen ? ' active' : ''}`}
                    aria-label={aiOpen ? t('editor.ai.close') : t('editor.ai.open')}
                    onClick={() => setAiOpen(open => !open)}
                  >
                    <AssistantIcon gradient={!aiOpen} />
                  </IconButton>
                </Tooltip>
              )}
              <Tooltip
                label={t('editor.header.actions.optimize')}
                side="bottom"
                portal
              >
                <Button
                  variant="text"
                  className="hub-button hub-button--secondary icon-only"
                  aria-label={t('editor.header.actions.optimize')}
                  onClick={() => dispatch(optimizerActions.open())}
                >
                  <SpeedOutlinedIcon />
                </Button>
              </Tooltip>
              <Tooltip
                label={t('editor.header.actions.code')}
                side="bottom"
                portal
              >
                <Button
                  variant="text"
                  className="hub-button hub-button--secondary icon-only"
                  aria-label={t('editor.header.actions.code')}
                  onClick={openCode}
                >
                  <CodeIcon />
                </Button>
              </Tooltip>
              <div className="preview-control">
                <SplitButton
                  ref={previewSplitButtonRef}
                  look="secondary"
                  extraTooltip={t('editor.header.actions.preview_options.title')}
                  popoverOffset={10}
                  disabled={
                    loadingPreview || isInstallingProject || isDetectingCustomCode || isOffline
                  }
                  onClick={handleOpenPreview}
                  startIcon={previewIcon}
                  extra={
                    <PreviewOptions
                      options={settings.previewOptions}
                      onChange={handleChangePreviewOptions}
                      onShowMobileQR={handleShowMobileQR}
                      supportsMultiInstance={supportsMultiInstance}
                      supportsMcp={supportsMcp}
                      projectPath={project.path}
                    />
                  }
                >
                  {t('editor.header.actions.play')}
                </SplitButton>
              </div>
              {publishOptions.length > 0 ? (
                <SplitButton
                  extraTooltip={t('editor.header.actions.publish_options.title')}
                  disabled={
                    loadingPublish || isInstallingProject || isDetectingCustomCode || isOffline
                  }
                  data-testid="editor-page-publish-button"
                  onClick={() => {
                    if (deployment?.status === 'pending') {
                      openModal('publish', 'deploy');
                    } else {
                      handlePublishScene();
                    }
                  }}
                  startIcon={
                    isDeploying ? (
                      <Loader
                        size={20}
                        color="inherit"
                      />
                    ) : (
                      <PublicIcon />
                    )
                  }
                  extra={<PublishOptions options={publishOptions} />}
                >
                  {publishButtonText}
                </SplitButton>
              ) : (
                <Button
                  variant="text"
                  className="hub-button hub-button--primary"
                  disabled={
                    loadingPublish || isInstallingProject || isDetectingCustomCode || isOffline
                  }
                  data-testid="editor-page-publish-button"
                  onClick={handlePublishScene}
                  startIcon={
                    isDeploying ? (
                      <Loader
                        size={20}
                        color="inherit"
                      />
                    ) : (
                      <PublicIcon />
                    )
                  }
                >
                  {publishButtonText}
                </Button>
              )}
              <ConnectionStatusIndicator />
            </div>
          </Header>
          <div className="EditorBody">
            <iframe
              key={iframeReloadKey}
              className="inspector"
              data-testid="editor-page-iframe"
              src={iframeUrl}
              onLoad={handleIframeRef}
              // Grant cross-origin isolation to the inspector iframe so the Bevy
              // engine (nested one level deeper) can use SharedArrayBuffer. The
              // renderer document + inspector server carry COOP/COEP, but a
              // cross-origin child frame only becomes crossOriginIsolated when the
              // embedder explicitly delegates it via this Permissions-Policy. Inert
              // for the Babylon renderer.
              allow="cross-origin-isolated"
            ></iframe>
            {isReloadingInspector && (
              <div className="reload-overlay">
                {reloadTimedOut ? (
                  <div className="reload-overlay-error">
                    <div className="loading-error-title">{t('editor.loading.failed.title')}</div>
                    <div className="loading-error-message">
                      {t('editor.loading.failed.timeout')}
                    </div>
                    <Row>
                      <Button
                        variant="text"
                        className="hub-button hub-button--secondary"
                        startIcon={<ArrowBackIosIcon />}
                        onClick={handleBack}
                      >
                        {t('editor.loading.failed.back')}
                      </Button>
                      <Button
                        variant="text"
                        className="hub-button hub-button--primary"
                        startIcon={<RefreshIcon />}
                        onClick={handleRetryReload}
                      >
                        {t('editor.loading.failed.retry')}
                      </Button>
                    </Row>
                  </div>
                ) : (
                  <Loader />
                )}
              </div>
            )}
            {aiChatEnabled && aiOpen && (
              <>
                {aiResizing && <div className="ai-resize-overlay" />}
                <div
                  className="ai-resize-handle"
                  onMouseDown={startAiResize}
                  role="separator"
                  aria-orientation="vertical"
                />
                {aiDetached ? (
                  <DetachedPlaceholder
                    onDock={closeAiWindow}
                    width={aiPanelWidth}
                    onToggleRecording={recorder.press}
                    onCancelRecording={recorder.cancel}
                    onSendRecording={recorder.send}
                  />
                ) : (
                  <AiChatPanel
                    onClose={() => setAiOpen(false)}
                    onPopOut={openAiWindow}
                    onClearSelection={handleClearAiSelection}
                    width={aiPanelWidth}
                    onToggleRecording={recorder.press}
                    onCancelRecording={recorder.cancel}
                    onSendRecording={recorder.send}
                  />
                )}
              </>
            )}
          </div>
          <DeployModal
            type={modalState.type}
            project={project}
            onClose={handleCloseModal}
            initialStep={modalState.initialStep}
          />
          <OptimizeModal project={project} />
          <RecordingConsentModal
            open={recorder.consent !== null}
            downloadMb={recorder.consent?.downloadMb ?? 0}
            onAccept={recorder.acceptConsent}
            onCancel={recorder.dismissConsent}
          />
          {mobileQRData && (
            <MobileQRCode
              open={!!mobileQRData}
              onClose={handleCloseMobileQR}
              url={mobileQRData.url}
              qr={mobileQRData.qr}
            />
          )}
        </>
      )}
    </main>
  );
}
