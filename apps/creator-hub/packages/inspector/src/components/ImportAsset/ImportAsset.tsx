import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { useDrop } from 'react-dnd';
import { NativeTypes } from 'react-dnd-html5-backend';
import { HiOutlineUpload } from 'react-icons/hi';
import { GeneralLink, GeneralLocalAssets } from '@dcl/one-ui';
import { t } from '../../lib/i18n';
import { cx } from '../../lib/utils/cx';

import { getNode, DropTypesEnum, type LocalAssetDrop } from '../../lib/sdk/drag-drop';
import { EXTENSIONS } from '../../lib/data-layer/host/fs-utils';
import { isValidHttpsUrl } from '../../lib/utils/url';
import { useAssetImport } from '../../hooks/useAssetImport';
import { useUnpublishedAssetNotice } from '../../hooks/useUnpublishedAssetNotice';
import { selectIsUnpublished } from '../../redux/app';
import { useAppSelector } from '../../redux/hooks';

import { isModel } from '../EntityInspector/GltfInspector/utils';
import { isAudio } from '../EntityInspector/AudioSourceInspector/utils';
import { isModel as isTexture } from '../EntityInspector/MaterialInspector/Texture/utils';
import { type TreeNode } from '../ProjectAssetExplorer/ProjectView';
import { type AssetNodeItem } from '../ProjectAssetExplorer/types';

import FileInput from '../FileInput';
import type { InputRef } from '../FileInput/FileInput';
import { Modal } from '../Modal';
import { Dropdown } from '../ui/Dropdown';
import { Message, MessageType } from '../ui/Message';
import { Slider } from './Slider';
import { Error } from './Error';
import { UrlInputModal } from './UrlInputModal';

import { ACCEPTED_FILE_TYPES, formatPathOption, invalidFileMessage } from './utils';
import {
  type ImportAssetProps,
  type FieldModeProps,
  type WrapperModeProps,
  isFieldMode,
} from './types';

import './ImportAsset.css';

/** The heading of the error view: how many of the selected files cannot be imported. */
function failedToImportMessage(assets: { error?: unknown }[]): string {
  const failed = assets.filter($ => $.error).length;
  return failed > 1
    ? t('{count} assets failed to import', { count: failed })
    : t('Asset failed to import');
}

type NativeFileDrop = { files: File[] };

const ACCEPTED_FILE_TYPES_STR = Object.values(ACCEPTED_FILE_TYPES)
  .flat()
  .join('/')
  .replaceAll('.', '')
  .toUpperCase();

const FieldMode: React.FC<
  FieldModeProps & {
    onStartImport: (files: File[]) => Promise<void>;
    isImportModalOpen: boolean;
  }
> = ({
  value,
  label,
  error,
  className,
  options = [],
  onChange,
  onDrop,
  acceptURLs = false,
  showFileExplorer = true,
  allowCatalogDrop = true,
  isValidFile,
  openFileExplorerOnMount = false,
  disabled,
  accept = EXTENSIONS,
  onStartImport,
  isImportModalOpen,
}) => {
  // The error of the last refused drop. It lasts until the field moves on: a new value, a new
  // error from the parent, or another drag over the field.
  const [invalidDrop, setInvalidDrop] = useState<string | null>(null);
  const [isUrlModalOpen, setIsUrlModalOpen] = useState(false);
  const inputRef = useRef<HTMLInputElement>(null);
  const isUnpublished = useAppSelector(selectIsUnpublished);
  const noticeIfUnpublished = useUnpublishedAssetNotice();

  useEffect(() => {
    setInvalidDrop(null);
  }, [value, error]);

  useEffect(() => {
    if (openFileExplorerOnMount && !isImportModalOpen) {
      inputRef.current?.click();
    }
  }, [openFileExplorerOnMount, isImportModalOpen]);

  const notifyChange = useCallback(
    (newValue: string) => {
      onDrop?.(newValue);
      onChange?.({ target: { value: newValue } } as React.ChangeEvent<HTMLInputElement>);
      if (!isValidHttpsUrl(newValue)) noticeIfUnpublished(newValue);
    },
    [onDrop, onChange, noticeIfUnpublished],
  );

  const isValidNode = useCallback(
    (node: TreeNode): node is AssetNodeItem => {
      return isValidFile ? isValidFile(node) : isModel(node) || isAudio(node) || isTexture(node);
    },
    [isValidFile],
  );

  // A file dragged in from the computer imports through this field and sets its value, as the
  // file picker does. It is taken here before the editor-wide drop, which skips handled drops.
  // The whole field (label, box, buttons) is the target, so the editor-wide overlay stays hidden
  // anywhere over it. A disabled field takes no files, so the overlay shows over it.
  const [{ canDrop, isFileOver }, drop] = useDrop(
    () => ({
      accept: [
        ...(allowCatalogDrop ? [DropTypesEnum.LocalAsset] : []),
        ...(showFileExplorer && !disabled ? [NativeTypes.FILE] : []),
      ],
      // Runs before the drop too, so a refused drop's message replaces this one.
      hover: () => setInvalidDrop(null),
      drop: (item: LocalAssetDrop | NativeFileDrop, monitor) => {
        if (disabled || monitor.didDrop()) return;

        if (monitor.getItemType() === NativeTypes.FILE) {
          const file = (item as NativeFileDrop).files[0];
          if (!file) return;
          const accepted = accept.some(ext => file.name.toLowerCase().endsWith(ext.toLowerCase()));
          setInvalidDrop(accepted ? null : invalidFileMessage(file.name, accept));
          if (accepted) void onStartImport([file]);
          return;
        }

        const { value, context } = item as LocalAssetDrop;
        const node = context.tree.get(value)!;
        const element = getNode(node, context.tree, isValidNode);

        if (element) {
          notifyChange(element.asset.src);
          setInvalidDrop(null);
        } else {
          setInvalidDrop(t("This asset can't be used in this field."));
        }
      },
      canDrop: (item: LocalAssetDrop | NativeFileDrop, monitor) => {
        if (disabled) return false;
        // A file's name is unreadable until the drop, so its type is checked then.
        if (monitor.getItemType() === NativeTypes.FILE) return !isImportModalOpen;
        const { value, context } = item as LocalAssetDrop;
        const node = context.tree.get(value)!;
        return !!getNode(node, context.tree, isValidNode);
      },
      // A catalog drag highlights every field that takes it; a file only the one under it.
      collect: monitor => {
        const isFile = monitor.getItemType() === NativeTypes.FILE;
        return {
          canDrop: !isFile && monitor.canDrop(),
          isFileOver: isFile && monitor.canDrop() && monitor.isOver(),
        };
      },
    }),
    [
      isValidNode,
      notifyChange,
      allowCatalogDrop,
      showFileExplorer,
      disabled,
      accept,
      onStartImport,
      isImportModalOpen,
    ],
  );

  const handleDropdownChange = useCallback(
    ({ target: { value } }: React.ChangeEvent<HTMLSelectElement>) => {
      const selectedValue = Array.isArray(value) ? value[0] : value;
      notifyChange(selectedValue);
    },
    [notifyChange],
  );

  const handleFileChange = useCallback(
    async (event: React.ChangeEvent<HTMLInputElement>) => {
      const file = event.target.files?.[0];
      if (file) {
        setInvalidDrop(null);
        await onStartImport([file]);
      }
      // reset input to allow re-selecting the same file
      if (inputRef.current) {
        inputRef.current.value = '';
      }
    },
    [onStartImport],
  );

  const handleAcceptUrl = useCallback(
    (url: string) => {
      notifyChange(url);
      setIsUrlModalOpen(false);
    },
    [notifyChange],
  );

  // build dropdown options, including the current value when the list can't have it: a URL, or a
  // file outside the catalog that a publish leaves out (`.dclignore`)
  const dropdownOptions = useMemo(() => {
    let opts = options;

    const currentValue = value?.toString();
    const isUrl = !!currentValue && isValidHttpsUrl(currentValue);
    const showValue = isUrl ? acceptURLs : !!currentValue && isUnpublished(currentValue);
    if (currentValue && showValue && !options.some(opt => opt.value === currentValue)) {
      opts = [{ label: currentValue, value: currentValue }, ...options];
    }

    return opts.map(formatPathOption);
  }, [acceptURLs, value, options, isUnpublished]);

  const currentValueStr = value?.toString();
  const initialUrlValue =
    currentValueStr && isValidHttpsUrl(currentValueStr) ? currentValueStr : '';
  // A refused drop is the latest thing that happened to the field, so its error shows first.
  const errorText = invalidDrop ?? error;
  const unpublished =
    !!currentValueStr && !isValidHttpsUrl(currentValueStr) && isUnpublished(currentValueStr);

  return (
    <>
      <div
        ref={drop}
        className={cx('ImportAssetField', className)}
      >
        <div
          className={cx('ImportAssetFieldContainer', {
            error: !!errorText,
            disabled,
            droppeable: canDrop || isFileOver,
          })}
        >
          <Dropdown
            label={label}
            disabled={disabled}
            // Outlines the box in red; the message itself shows below the field.
            error={!!errorText}
            options={dropdownOptions}
            value={currentValueStr}
            searchable
            onChange={handleDropdownChange}
          />

          <input
            type="file"
            ref={inputRef}
            onChange={handleFileChange}
            accept={accept.join(',')}
          />

          {acceptURLs && (
            <button
              className="ImportAssetFieldButton"
              onClick={() => setIsUrlModalOpen(true)}
              disabled={disabled}
            >
              <GeneralLink
                size={16}
                aria-hidden
              />
            </button>
          )}

          {showFileExplorer && (
            <button
              className="ImportAssetFieldButton"
              onClick={() => inputRef.current?.click()}
              disabled={disabled}
            >
              <GeneralLocalAssets
                size={16}
                aria-hidden
              />
            </button>
          )}
        </div>

        {errorText && (
          <Message
            text={errorText}
            type={MessageType.ERROR}
          />
        )}
        {!errorText && unpublished && (
          <Message
            text={t("Left out of the published scene: players won't see this file.")}
            type={MessageType.WARNING}
          />
        )}
      </div>

      {acceptURLs && (
        <UrlInputModal
          isOpen={isUrlModalOpen}
          initialValue={initialUrlValue}
          onClose={() => setIsUrlModalOpen(false)}
          onAccept={handleAcceptUrl}
        />
      )}
    </>
  );
};

interface WrapperModeInternalProps extends WrapperModeProps {
  onStartImport: (files: File[]) => Promise<void>;
  isImportModalOpen: boolean;
  pendingAssetsCount: number;
}

const WrapperMode = React.forwardRef<InputRef, WrapperModeInternalProps>(
  ({ children, disabled, onStartImport, isImportModalOpen, pendingAssetsCount }, ref) => {
    const [isHover, setIsHover] = useState(false);

    const showDropOverlay = pendingAssetsCount === 0 && isHover;

    // Files dropped anywhere in the editor import, not only over this panel. The overlay lets
    // pointer events through, so a drop still reaches an asset field under it; the Bevy
    // viewport's own overlay catches file drags above its iframe (Renderer).
    // Without children it renders nothing in place: a drop-only importer.
    return (
      <div className={cx('ImportAsset', { ImportAssetDropOnly: children === undefined })}>
        <FileInput
          ref={ref}
          disabled={isImportModalOpen || disabled}
          onDrop={onStartImport}
          onHover={setIsHover}
          dropTarget="document"
          multiple
        >
          {children !== undefined && <div className="children">{children}</div>}
        </FileInput>
        {showDropOverlay &&
          createPortal(
            <div className="ImportAssetDropOverlay">
              <div className="ImportAssetDropOverlayBox">
                <div className="upload-icon">
                  <HiOutlineUpload />
                </div>
                <span className="text">
                  {t('Drop {ACCEPTED_FILE_TYPES_STR} files to import them', {
                    ACCEPTED_FILE_TYPES_STR,
                  })}
                </span>
              </div>
            </div>,
            document.body,
          )}
      </div>
    );
  },
);

const ImportAsset = React.forwardRef<InputRef, ImportAssetProps>((props, ref) => {
  const isField = isFieldMode(props);
  const multiple = props.multiple ?? !isField;
  const accept = props.accept ?? EXTENSIONS;

  // use a ref to avoid stale closure issues with callbacks
  const propsRef = useRef(props);
  propsRef.current = props;

  const handleImportComplete = useCallback((paths: string[]) => {
    const currentProps = propsRef.current;
    currentProps.onImportComplete?.(paths);

    if (paths.length === 0) return;

    if (isFieldMode(currentProps)) {
      currentProps.onDrop?.(paths[0]);
      currentProps.onChange?.({
        target: { value: paths[0] },
      } as React.ChangeEvent<HTMLInputElement>);
    } else {
      currentProps.onSave?.();
    }
  }, []);

  const {
    isModalOpen,
    isImporting,
    pendingAssets,
    areAssetsValid,
    importError,
    textureToolsDownloadMb,
    startImport,
    submitImport,
    cancelImport,
    isNameAvailable,
  } = useAssetImport({
    multiple,
    acceptExtensions: accept,
    validateFile: props.validateFile,
    onImportComplete: handleImportComplete,
  });

  return (
    <>
      {isField ? (
        <FieldMode
          {...(props as FieldModeProps)}
          accept={accept}
          onStartImport={startImport}
          isImportModalOpen={isModalOpen}
        />
      ) : (
        <WrapperMode
          ref={ref}
          {...(props as WrapperModeProps)}
          onStartImport={startImport}
          isImportModalOpen={isModalOpen}
          pendingAssetsCount={pendingAssets.length}
        />
      )}

      <Modal
        isOpen={isModalOpen}
        onRequestClose={cancelImport}
        className="ImportAssetModal Modal--glow"
        overlayClassName="ImportAssetModalOverlay"
      >
        {areAssetsValid ? (
          <Slider
            assets={pendingAssets}
            onSubmit={submitImport}
            onCancel={cancelImport}
            isNameAvailable={isNameAvailable}
            isImporting={isImporting}
            textureToolsDownloadMb={textureToolsDownloadMb}
          />
        ) : (
          <Error
            assets={pendingAssets}
            errorMessage={importError ?? failedToImportMessage(pendingAssets)}
            primaryAction={{ name: 'OK', onClick: cancelImport }}
          />
        )}
      </Modal>
    </>
  );
});

export default ImportAsset;
