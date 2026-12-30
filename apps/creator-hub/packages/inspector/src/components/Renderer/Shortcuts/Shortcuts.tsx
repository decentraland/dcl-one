import React, { useCallback, useMemo } from 'react';
import {
  MdOutlineZoomIn as ZoomInIcon,
  MdOutlineZoomOut as ZoomOutIcon,
  MdKeyboard as KeyboardIcon,
} from 'react-icons/md';
import { HiOutlineViewfinderCircle as ResetCameraIcon } from 'react-icons/hi2';
import { t, tRich } from '../../../lib/i18n';
import { cx } from '../../../lib/utils/cx';

import { useContainerSize } from '../../../hooks/useContainerSize';
import { useOutsideClick } from '../../../hooks/useOutsideClick';
import { Button } from '../../Button';
import { InfoTooltip } from '../../ui';
import type { Props } from './types';

import './Shortcuts.css';

const ICON_SIZE = 18;
const isMac = /Mac|iPhone|iPod|iPad/.test(navigator.userAgent);
const prefixKey = isMac ? '⌘' : 'ctrl';

const key = (text: React.ReactNode) => <span className="Key">{text}</span>;

const Shortcuts: React.FC<Props> = ({
  viewport,
  areaSelect,
  onResetCamera,
  onZoomIn,
  onZoomOut,
}) => {
  const [showShortcuts, setShowShortcuts] = React.useState(false);
  // Measure the viewport container, never the shared canvas: Bevy hides that canvas
  // (display:none) while its iframe renders, so observing it reports height 0 and the
  // overlay loses its height cap (#1602).
  const { height } = useContainerSize(viewport);

  const maxOverlayHeight = useMemo(() => {
    return (height ?? 600) - 60;
  }, [height]);

  const handleToggleShortcutsOverlay = useCallback(
    (e: React.MouseEvent<HTMLButtonElement> | MouseEvent) => {
      e.preventDefault();
      e.stopPropagation();
      setShowShortcuts(value => !value);
    },
    [showShortcuts, setShowShortcuts],
  );

  const overlayRef = useOutsideClick(handleToggleShortcutsOverlay);

  return (
    <div className="Shortcuts">
      <div className="Buttons">
        <InfoTooltip
          text={t('Reset Camera')}
          trigger={
            <Button
              variant="secondary"
              size="sm"
              aria-label={t('Reset Camera')}
              onClick={onResetCamera}
            >
              <ResetCameraIcon size={ICON_SIZE} />
            </Button>
          }
          position="top center"
        />
        <div className="ZoomButtons">
          <InfoTooltip
            text={t('Zoom In')}
            trigger={
              <Button
                variant="secondary"
                size="sm"
                aria-label={t('Zoom In')}
                onClick={onZoomIn}
              >
                <ZoomInIcon size={ICON_SIZE} />
              </Button>
            }
            position="top center"
          />
          <InfoTooltip
            text={t('Zoom Out')}
            trigger={
              <Button
                variant="secondary"
                size="sm"
                aria-label={t('Zoom Out')}
                onClick={onZoomOut}
              >
                <ZoomOutIcon size={ICON_SIZE} />
              </Button>
            }
            position="top center"
          />
        </div>
        <InfoTooltip
          text={t('View Shortcuts')}
          trigger={
            <Button
              variant="secondary"
              size="sm"
              aria-label={t('View Shortcuts')}
              className={cx({ Active: showShortcuts })}
              onClick={handleToggleShortcutsOverlay}
            >
              <KeyboardIcon size={ICON_SIZE} />
            </Button>
          }
          openOnTriggerMouseEnter={!showShortcuts}
          closeOnTriggerClick={true}
          position="top center"
        />
      </div>
      {showShortcuts && (
        <div
          ref={overlayRef}
          className="Overlay"
          style={{ maxHeight: maxOverlayHeight }}
        >
          <h2 className="Header">{t('Shortcuts')}</h2>
          <div className="Items">
            <h5 className="SubHeader">{t('General')}</h5>
            <div className="Item">
              <div className="Title">{t('Pan Camera')}</div>
              <div className="Description">
                <span className="Key">W</span>
                <span className="Key">A</span>
                <span className="Key">S</span>
                <span className="Key">D</span>
                <span className="Key">Q</span>
                <span className="Key">E</span>
              </div>
            </div>
            <div className="Item">
              <div className="Title">{t('Rotate Camera')}</div>
              <div className="Description Vertical">
                <div>
                  <span className="Key">{t('Right Mouse Button')}</span>+
                  <span className="Key">{t('Drag')}</span>
                </div>
                <span className="Option">{t('or')}</span>
                <div>
                  {tRich('Hold <key>{modifier}</key>+<key>Click & Drag</key>', {
                    modifier: isMac ? t('Option') : 'Alt',
                    key,
                  })}
                </div>
              </div>
            </div>
            <div className="Item">
              <div className="Title">{t('Select Multiple Items')}</div>
              <div className="Description">
                {tRich('Hold <key>{modifier}</key> and click', { modifier: prefixKey, key })}
              </div>
            </div>
            {areaSelect && (
              <>
                <div className="Item">
                  <div className="Title">{t('Select an Area')}</div>
                  <div className="Description">
                    <span className="Key">{t('Click & Drag')}</span>
                  </div>
                </div>
                <div className="Item">
                  <div className="Title">{t('Add an Area')}</div>
                  <div className="Description">
                    {tRich('Hold <key>shift</key> and drag', { key })}
                  </div>
                </div>
                <div className="Item">
                  <div className="Title">{t('Deselect an Area')}</div>
                  <div className="Description">
                    {tRich('Hold <key>{modifier}</key> and drag', { modifier: prefixKey, key })}
                  </div>
                </div>
              </>
            )}
            <div className="Item">
              <div className="Title">{t('Save')}</div>
              <div className="Description">
                <span className="Key">{prefixKey}</span>+<span className="Key">S</span>
              </div>
            </div>
            <div className="Item">
              <div className="Title">{t('Undo')}</div>
              <div className="Description">
                <span className="Key">{prefixKey}</span>+<span className="Key">Z</span>
              </div>
            </div>
            <div className="Item">
              <div className="Title">{t('Redo')}</div>
              <div className="Description">
                <span className="Key">{prefixKey}</span>+<span className="Key">Y</span>
              </div>
            </div>
            <div className="Item">
              <div className="Title">{t('Copy')}</div>
              <div className="Description">
                <span className="Key">{prefixKey}</span>+<span className="Key">C</span>
              </div>
            </div>
            <div className="Item">
              <div className="Title">{t('Paste')}</div>
              <div className="Description">
                <span className="Key">{prefixKey}</span>+<span className="Key">V</span>
              </div>
            </div>
            <div className="Item">
              <div className="Title">{t('Reset Camera')}</div>
              <div className="Description">
                <span className="Key">{t('space')}</span>
              </div>
            </div>
            <div className="Item">
              <div className="Title">{t('Zoom In / Out')}</div>
              <div className="Description">
                <span className="Key">+</span>
                <span className="Key">-</span>
              </div>
            </div>
          </div>
          <div className="Items">
            <h5 className="SubHeader">{t('Item Selected')}</h5>
            <div className="Item">
              <div className="Title">{t('Snap to Grid')}</div>
              <div className="Description">{tRich('Hold <key>shift</key>', { key })}</div>
            </div>
            <div className="Item">
              <div className="Title">{t('Toggle Positioning')}</div>
              <div className="Description">{tRich('<key>M</key> or <key>G</key>', { key })}</div>
            </div>
            <div className="Item">
              <div className="Title">{t('Toggle Rotating')}</div>
              <div className="Description">
                <span className="Key">R</span>
              </div>
            </div>
            <div className="Item">
              <div className="Title">{t('Toggle Scaling')}</div>
              <div className="Description">
                <span className="Key">X</span>
              </div>
            </div>
            <div className="Item">
              <div className="Title">{t('Duplicate')}</div>
              <div className="Description">
                <span className="Key">{prefixKey}</span>+<span className="Key">D</span>
              </div>
            </div>
            <div className="Item">
              <div className="Title">{t('Delete')}</div>
              <div className="Description">
                {tRich('<key>del</key> or <key>backspace</key>', { key })}
              </div>
            </div>
            <div className="Item">
              <div className="Title">{t('Focus on Selected')}</div>
              <div className="Description">
                <span className="Key">F</span>
              </div>
            </div>
          </div>
          <div className="Items">
            <h5 className="SubHeader">{t('Transform by an Exact Amount')}</h5>
            <p className="Note">
              {t(
                'After picking a tool, type the amount instead of dragging. Typed values ignore snapping, and move the selection relative to where it is now.',
              )}
            </p>
            <div className="Item">
              <div className="Title">{t('Choose an Axis')}</div>
              <div className="Description">
                <span className="Key">X</span>
                <span className="Key">Y</span>
                <span className="Key">Z</span>
              </div>
            </div>
            <div className="Item">
              <div className="Title">{t('Enter an Amount')}</div>
              <div className="Description">
                <span className="Key">0</span>-<span className="Key">9</span>
                <span className="Key">.</span>
                <span className="Key">-</span>
              </div>
            </div>
            <div className="Item">
              <div className="Title">{t('Apply or Cancel')}</div>
              <div className="Description">
                {tRich('<key>enter</key> or <key>esc</key>', { key })}
              </div>
            </div>
            <div className="Item">
              <div className="Title">{t('Rotate 15° on X')}</div>
              <div className="Description">
                <span className="Key">R</span>
                <span className="Key">X</span>
                <span className="Key">1</span>
                <span className="Key">5</span>
                <span className="Key">{t('enter')}</span>
              </div>
            </div>
            <div className="Item">
              <div className="Title">{t('Scale Up ×2')}</div>
              <div className="Description">
                <span className="Key">X</span>
                <span className="Key">2</span>
                <span className="Key">{t('enter')}</span>
              </div>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};

export default React.memo(Shortcuts);
