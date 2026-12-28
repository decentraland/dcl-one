import { useCallback, useEffect, useState } from 'react';
import type { ReactNode } from 'react';
import Checkbox from '/@/atoms/Checkbox';
import IconButton from '/@/atoms/IconButton';
import Spinner from '/@/atoms/Spinner';
import Text from '/@/atoms/Text';
import TextField from '/@/atoms/TextField';
import { Tooltip } from '@dcl/one-ui';
import { LIGHT_REGULAR_TOOLTIP } from '/@/themes/tooltip';

import { ai, misc } from '#preload';

import { cliSetup, type AiProviderInfo } from '/shared/types/ai';
import { t } from '/@/modules/store/translation/utils';
import { ContentCopyIcon, InfoOutlinedIcon, KeyboardArrowDownIcon } from '/@/atoms/icons-material';
import { signOutCli, useCliSignIn } from '/@/hooks/useCliSignIn';
import { SignInCodeField } from '/@/components/SignInCodeField';
import { ToggleRow } from '../../ToggleRow';
import type { BaseTabProps } from '../../types';

import './styles.css';

/** A lightweight expand/collapse section built from a chevron and a title. */
function Accordion({
  title,
  expanded,
  onToggle,
  compact = false,
  children,
}: {
  title: ReactNode;
  expanded: boolean;
  onToggle: () => void;
  /** The smaller header of a section inside another one. */
  compact?: boolean;
  children: ReactNode;
}) {
  return (
    <div className={`SettingsAccordion${compact ? ' compact' : ''}`}>
      <button
        type="button"
        className="SettingsAccordionHeader"
        aria-expanded={expanded}
        onClick={onToggle}
      >
        <KeyboardArrowDownIcon
          className={`SettingsAccordionChevron${expanded ? ' expanded' : ''}`}
        />
        <span className="SettingsAccordionTitle">{title}</span>
      </button>
      {expanded && <div className="SettingsAccordionBody">{children}</div>}
    </div>
  );
}

/** An icon-only copy button: its tip shows the confirmation and a live region announces it. */
function CopyButton({
  className,
  value,
  label,
  copiedLabel,
}: {
  className: string;
  value: string;
  label: string;
  copiedLabel: string;
}) {
  const [copied, setCopied] = useState(false);
  const [pointed, setPointed] = useState(false);
  const copy = useCallback(() => {
    void misc.copyToClipboard(value).then(() => {
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    });
  }, [value]);
  return (
    <>
      <Tooltip
        label={copied ? copiedLabel : label}
        open={pointed || copied}
        onOpenChange={setPointed}
        side="top"
        portal
      >
        <IconButton
          size="small"
          className={className}
          aria-label={label}
          onClick={copy}
        >
          <ContentCopyIcon tone={copied ? 'primary' : 'inherit'} />
        </IconButton>
      </Tooltip>
      {/* A changed aria-label is not announced on a focused button, so the confirmation is said here. */}
      <span
        role="status"
        className="CopyStatus"
      >
        {copied ? copiedLabel : ''}
      </span>
    </>
  );
}

/** A read-only command line with a copy button and an optional label above it. */
function CommandField({ label, value }: { label?: string; value: string }) {
  return (
    <div className="CommandFieldWrapper">
      {label !== undefined && (
        <Text
          variant="caption"
          className="CommandFieldLabel"
        >
          {label}
        </Text>
      )}
      <div className="CommandField">
        <code>{value}</code>
        <CopyButton
          className="CommandFieldCopy"
          value={value}
          label={t('modal.app_settings.fields.ai_connect.copy')}
          copiedLabel={t('popup.copied_to_clipboard')}
        />
      </div>
    </div>
  );
}

/** One agent in the Connect section: status, in-app sign in/out and a Via Terminal fallback. */
function AgentConnect({
  info,
  onRecheck,
}: {
  info: AiProviderInfo;
  onRecheck: () => Promise<void>;
}) {
  const [pending, setPending] = useState(false);
  const track = useCallback((work: Promise<unknown>) => {
    setPending(true);
    void work.finally(() => setPending(false));
  }, []);
  const recheck = useCallback(() => track(onRecheck()), [track, onRecheck]);
  const { signIn, start, cancel, submitCode } = useCliSignIn(info.id, recheck);
  const reloginInTerminal = info.needsLogin === true && !info.managedSignIn;
  const [terminalOpen, setTerminalOpen] = useState(
    reloginInTerminal || (info.desktopInstalled === true && !info.managedSignIn),
  );
  const cmds = cliSetup(info.id, navigator.userAgent.includes('Windows'));

  const [signOutError, setSignOutError] = useState<string | null>(null);
  const handleSignOut = useCallback(() => {
    setSignOutError(null);
    track(
      signOutCli(info.id, 'settings')
        .catch(e => setSignOutError(e instanceof Error ? e.message : String(e)))
        .then(onRecheck),
    );
  }, [track, info.id, onRecheck]);
  const spinner = (signIn.busy || pending) && (
    <Spinner
      ring="wide"
      size={10}
      color="inherit"
      role="progressbar"
    />
  );

  return (
    <div className="AgentConnect">
      <div className="AgentConnectHeader">
        <span className="AgentName">{info.label}</span>
        {info.available && info.needsLogin === true && (
          <span className="AgentStatus">
            <span className="AgentStatusDot warning" />
            {t('editor.ai.setup.needs_login_status')}
          </span>
        )}
        {info.available && info.needsLogin !== true && (
          <span className="AgentStatus">
            <span className="AgentStatusDot" />
            {t('modal.app_settings.fields.ai_connect.connected')}
          </span>
        )}
        {info.available ? (
          info.managedSignIn === true && (
            <Tooltip
              {...LIGHT_REGULAR_TOOLTIP}
              label={t('modal.app_settings.fields.ai_connect.sign_out_shared', {
                agent: info.label,
              })}
              disabled={pending}
              enterDelay={150}
              side="top"
              portal
              className="AgentSignTip"
            >
              <button
                type="button"
                className="AgentSignLink"
                disabled={pending}
                onClick={handleSignOut}
              >
                {spinner}
                {t('modal.app_settings.fields.ai_connect.sign_out')}
              </button>
            </Tooltip>
          )
        ) : signIn.busy ? (
          <button
            type="button"
            className="AgentSignLink"
            onClick={cancel}
          >
            {spinner}
            {t('modal.app_settings.fields.ai_connect.cancel')}
          </button>
        ) : info.managedSignIn === true ? (
          <button
            type="button"
            className="AgentSignLink primary"
            disabled={pending}
            onClick={() => void start()}
          >
            {spinner}
            {t('modal.app_settings.fields.ai_connect.sign_in')}
          </button>
        ) : null}
      </div>
      {signIn.busy && signIn.message !== '' && (
        <Text
          variant="caption"
          tone="secondary"
        >
          {signIn.message}
        </Text>
      )}
      {signIn.url !== null && <CommandField value={signIn.url} />}
      {signIn.busy && signIn.url !== null && signIn.acceptsCode && (
        <SignInCodeField onSubmit={submitCode} />
      )}
      {signOutError !== null && (
        <Text
          variant="caption"
          tone="error"
        >
          {signOutError}
        </Text>
      )}
      {signIn.error !== null && (
        <Text
          variant="caption"
          tone="error"
        >
          {signIn.error}
        </Text>
      )}
      {info.needsLogin === true && (
        <Text
          variant="caption"
          tone="secondary"
        >
          {t(
            info.managedSignIn
              ? 'editor.ai.setup.needs_login_managed_help'
              : 'editor.ai.setup.needs_login_help',
          )}
        </Text>
      )}
      {info.desktopInstalled === true && (
        <Text
          variant="caption"
          tone="secondary"
        >
          {t('editor.ai.setup.desktop_detected')}
        </Text>
      )}
      {info.id === 'gemini' && (
        <Text
          variant="caption"
          tone="secondary"
        >
          {t('editor.ai.setup.gemini_plan_note')}
        </Text>
      )}
      <Accordion
        compact
        title={t('modal.app_settings.fields.ai_connect.via_terminal')}
        expanded={terminalOpen}
        onToggle={() => setTerminalOpen(o => !o)}
      >
        <CommandField
          label={t('modal.app_settings.fields.ai_connect.install')}
          value={cmds.install}
        />
        {(reloginInTerminal ? cmds.relogin : [cmds.signin]).map((cmd, i) => (
          <CommandField
            key={cmd}
            label={i === 0 ? t('modal.app_settings.fields.ai_connect.sign_in_label') : undefined}
            value={cmd}
          />
        ))}
        <button
          type="button"
          className="AgentGuideLink"
          onClick={() => void misc.openExternal(cmds.guideUrl)}
        >
          <InfoOutlinedIcon />
          <span>{t('editor.ai.setup.install_guide', { provider: info.label })}</span>
        </button>
      </Accordion>
      {info.needsLogin === true && (
        <Text
          variant="caption"
          tone="secondary"
        >
          {t('editor.ai.setup.api_key_alternative', {
            envVar: cmds.apiKeyEnv,
            setting: t('modal.app_settings.fields.ai_api_key.label'),
          })}
        </Text>
      )}
    </div>
  );
}

// `children` renders at the end of the tab, inside its layout: the settings modal passes the
// store-backed sharing section this way, since this tab itself takes only settings props.
const AiTab: React.FC<BaseTabProps & { children?: ReactNode }> = ({
  settings,
  updateSettings,
  children,
}) => {
  const handleAiAssistantChange = useCallback(
    (checked: boolean) => {
      updateSettings({
        ...settings,
        aiAssistant: checked,
        useApiKeyFromEnv: checked ? settings.useApiKeyFromEnv : false,
      });
    },
    [settings, updateSettings],
  );

  const handleUseApiKeyFromEnvChange = useCallback(
    (checked: boolean) => {
      updateSettings({ ...settings, useApiKeyFromEnv: checked });
    },
    [settings, updateSettings],
  );

  const handleExposeMcpChange = useCallback(
    (checked: boolean) => {
      updateSettings({ ...settings, exposeMcpServer: checked });
    },
    [settings, updateSettings],
  );

  const [providers, setProviders] = useState<AiProviderInfo[]>([]);
  const [connectOpen, setConnectOpen] = useState(true);
  const recheckProviders = useCallback(
    () =>
      ai.detectProviders(settings.useApiKeyFromEnv).then(
        list => setProviders(list),
        () => setProviders([]),
      ),
    [settings.useApiKeyFromEnv],
  );
  useEffect(() => {
    if (!settings.aiAssistant) {
      setProviders([]);
      return;
    }
    void recheckProviders();
    // Signing in or out in a terminal happens outside the app, so check again on return.
    const onFocus = () => void recheckProviders();
    window.addEventListener('focus', onFocus);
    return () => window.removeEventListener('focus', onFocus);
  }, [settings.aiAssistant, recheckProviders]);

  const [mcpInfo, setMcpInfo] = useState<{ url: string; token: string } | null>(null);
  useEffect(() => {
    if (!settings.exposeMcpServer) {
      setMcpInfo(null);
      return;
    }
    let cancelled = false;
    const fetchInfo = () =>
      void ai.getMcpServerInfo().then(
        info => !cancelled && setMcpInfo(info),
        () => !cancelled && setMcpInfo(null),
      );
    fetchInfo();
    // The switch flips here before main has granted access (the save is async), so the first
    // fetch can come back empty; main says when access actually changed.
    const { cleanup } = ai.onExternalAccessChanged(fetchInfo);
    return () => {
      cancelled = true;
      cleanup();
    };
  }, [settings.exposeMcpServer]);

  const mcpConfigSnippet =
    mcpInfo &&
    JSON.stringify(
      {
        mcpServers: {
          'creator-hub': {
            type: 'http',
            url: mcpInfo.url,
            headers: { Authorization: `Bearer ${mcpInfo.token}` },
          },
        },
      },
      null,
      2,
    );

  return (
    <div className="FormContainer AiTab">
      <div className="AiField SettingsToggleField">
        <ToggleRow
          checked={!!settings.aiAssistant}
          label={t('modal.app_settings.fields.ai_assistant.label')}
          onChange={handleAiAssistantChange}
        />
        <Text
          variant="body2"
          className="AiHint SettingsHint"
        >
          {t('modal.app_settings.fields.ai_assistant.help')}
        </Text>

        {settings.aiAssistant && (
          <div className="AiNestedField">
            <div className="AiApiKeyField">
              <Checkbox
                className="SettingsCheckbox SettingsCheckboxStrong"
                checked={!!settings.useApiKeyFromEnv}
                onChange={handleUseApiKeyFromEnvChange}
              >
                {t('modal.app_settings.fields.ai_api_key.label')}
              </Checkbox>
              <Text
                variant="caption"
                className="AiApiKeyNote SettingsNote"
              >
                {t('modal.app_settings.fields.ai_api_key.help')}
              </Text>
            </div>

            <Accordion
              title={t('modal.app_settings.fields.ai_connect.title')}
              expanded={connectOpen}
              onToggle={() => setConnectOpen(o => !o)}
            >
              <div className="AgentConnectList">
                {providers.map(info => (
                  <AgentConnect
                    key={info.id}
                    info={info}
                    onRecheck={recheckProviders}
                  />
                ))}
              </div>
            </Accordion>
          </div>
        )}
      </div>

      {/* Not nested under the assistant: outside agents are a separate grant, so the switch
          that revokes it must stay visible whatever the assistant setting is. */}
      <hr className="AiDivider" />
      <div className="AiField SettingsToggleField">
        <ToggleRow
          checked={!!settings.exposeMcpServer}
          label={t('modal.app_settings.fields.mcp_server.label')}
          onChange={handleExposeMcpChange}
        />
        <Text
          variant="body2"
          className="AiHint SettingsHint"
        >
          {t('modal.app_settings.fields.mcp_server.help')}
        </Text>
        {settings.exposeMcpServer && (
          <div className="AiNestedField">
            {mcpConfigSnippet !== null && mcpConfigSnippet !== undefined ? (
              <>
                <TextField
                  className="McpConfigField"
                  aria-label={t('modal.app_settings.fields.mcp_server.label')}
                  value={mcpConfigSnippet}
                  multiline
                  fullWidth
                  minRows={7}
                  readOnly
                  endAdornment={
                    <CopyButton
                      className="McpConfigCopy"
                      value={mcpConfigSnippet}
                      label={t('modal.app_settings.fields.mcp_server.copy')}
                      copiedLabel={t('modal.app_settings.fields.mcp_server.copied')}
                    />
                  }
                />
                <Text
                  variant="caption"
                  className="AiHint McpConfigNote"
                >
                  {t('modal.app_settings.fields.mcp_server.note')}
                </Text>
              </>
            ) : (
              <Spinner
                ring="wide"
                size={20}
                color="primary"
                role="progressbar"
              />
            )}
          </div>
        )}
      </div>
      {children}
    </div>
  );
};

export default AiTab;
