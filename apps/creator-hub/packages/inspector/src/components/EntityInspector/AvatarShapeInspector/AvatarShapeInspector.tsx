import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { PBAvatarShape } from '@dcl/ecs';
import { useDrop } from 'react-dnd';
import { AiOutlinePlus as AddIcon } from 'react-icons/ai';
import { MdOutlineEmojiPeople as EmoteIcon, MdReplay as ReplayIcon } from 'react-icons/md';

import { withSdk } from '../../../hoc/withSdk';
import { useHasComponent } from '../../../hooks/sdk/useHasComponent';
import { useComponentValue } from '../../../hooks/sdk/useComponentValue';
import { useRiggedWearableModels } from '../../../hooks/catalog/useRiggedWearableModels';
import { analytics, Event } from '../../../lib/logic/analytics';
import { withAssetDir } from '../../../lib/data-layer/host/fs-utils';
import { DropTypesEnum, type LocalAssetDrop } from '../../../lib/sdk/drag-drop';
import { CoreComponents } from '../../../lib/sdk/components';
import { PLAYER } from '../../../lib/sdk/tree';
import type { WearableCategory } from '../../../lib/logic/wearables';
import {
  DEFAULT_BODY_SHAPE,
  FACE_SLOTS,
  MAX_WEARABLES,
  getBaseOutfit,
  getSceneWearableCategory,
  getSceneWearableName,
  isSceneWearablePath,
  isWearableUrn,
  swapBaseOutfit,
} from '../../../lib/logic/wearables';
import { useAppSelector } from '../../../redux/hooks';
import { selectAssetCatalog } from '../../../redux/app';
import type { TreeNode } from '../../ProjectAssetExplorer/ProjectView';
import type { AssetNodeItem } from '../../ProjectAssetExplorer/types';
import { isEmoteAsset, isWearableAsset } from '../../ProjectAssetExplorer/utils';
import { BodyShapeToggle, BODY_SHAPE_OPTIONS } from '../../BodyShapeToggle';
import { Container } from '../../Container';
import { InfoTooltip, TextField } from '../../ui';
import { SwitchField } from '../../ui/SwitchField';
import { toColor3, toHex } from '../../ui/ColorField/utils';
import { WearablePreview } from '../../WearablePreview';
import type { AnimationItem, WearableItem } from './catalog';
import { fetchBaseWearables, fitsBodyShape, resolveWearables } from './catalog';
import { AnimationFlyout } from './AnimationFlyout';
import { CategoryMenu } from './CategoryMenu';
import { ColorSwatch } from './ColorSwatch';
import { useAnimation } from './useAnimation';
import { useCopyToSlotName } from './useCopyToSlotName';
import { useSceneThumbnails } from './useSceneThumbnails';
import { WearableFlyout } from './WearableFlyout';
import { OTHER_CREATOR_WARNING, WearableSlotRow } from './WearableSlotRow';
import type { Color3, WearItem } from './utils';
import {
  DEFAULT_EYE_COLOR,
  DEFAULT_HAIR_COLOR,
  DEFAULT_SKIN_COLOR,
  SLOT_COLORS,
  SWATCH_SLOTS,
  getNametagSuffix,
  getPreviewUrns,
  getSlotGroups,
  isOtherCreatorsWearable,
  nextExpressionTimestamp,
  removeCategory,
  removeWearableAt,
  toPreviewColor,
  toWearableRows,
  wearItem,
} from './utils';
import type { Props } from './types';

import styles from './AvatarShapeInspector.module.css';

const EMPTY_CATALOG = { basePath: '', assets: [] };

const COLOR_DEFAULTS = {
  skinColor: DEFAULT_SKIN_COLOR,
  hairColor: DEFAULT_HAIR_COLOR,
  eyeColor: DEFAULT_EYE_COLOR,
} as const;

type ColorKey = keyof typeof COLOR_DEFAULTS;

const COLOR_LABELS: Record<ColorKey, string> = {
  skinColor: 'Skin colour',
  hairColor: 'Hair colour',
  eyeColor: 'Eye colour',
};

type OpenFlyout =
  | { kind: 'wearable'; category: WearableCategory; anchor: HTMLElement }
  | { kind: 'animation'; anchor: HTMLElement };

function stem(path: string) {
  return (path.split('/').pop() ?? path).replace(/\.glb$/i, '');
}

function isLocalAsset(node: TreeNode | undefined): node is AssetNodeItem {
  return node?.type === 'asset';
}

export default withSdk<Props>(({ sdk, entity, initialOpen = true }) => {
  const { AvatarShape } = sdk.components;
  // On the Player, AvatarShape changes each visitor's own avatar: an unset field keeps their
  // profile, and the fields only an NPC uses are left out.
  const isPlayer = entity === PLAYER;
  const hasAvatarShape = useHasComponent(entity, AvatarShape);
  const [value, setValue] = useComponentValue<PBAvatarShape>(entity, AvatarShape);
  // The latest value, for work that finishes after an await (a copied file being put on).
  const valueRef = useRef(value);
  valueRef.current = value;
  const files = useAppSelector(selectAssetCatalog) ?? EMPTY_CATALOG;
  const copyToSlotName = useCopyToSlotName();
  const [resolved, setResolved] = useState<ReadonlyMap<string, WearableItem>>(new Map());
  const [flyout, setFlyout] = useState<OpenFlyout | null>(null);
  // Slots just added from a + menu, shown before an item is chosen for them.
  const [pending, setPending] = useState<ReadonlySet<WearableCategory>>(new Set());
  const dropRef = useRef<HTMLDivElement | null>(null);

  const wearables = value?.wearables ?? [];
  const wearablesKey = wearables.join('\n');
  const bodyShape = value?.bodyShape || (isPlayer ? '' : DEFAULT_BODY_SHAPE);
  const outfit = getBaseOutfit(bodyShape || DEFAULT_BODY_SHAPE);
  // The worn URNs, and the face an NPC shows in a slot its list leaves out.
  const urns = useMemo(
    () => [
      ...wearables.filter(isWearableUrn),
      ...(isPlayer ? [] : FACE_SLOTS.map($ => outfit[$]!).filter(Boolean)),
    ],
    [wearablesKey, isPlayer, bodyShape],
  );

  useEffect(() => {
    if (!urns.length) return;
    let current = true;
    void resolveWearables(urns).then(items => {
      if (!current) return;
      setResolved(previous => {
        const next = new Map(previous);
        items.forEach(item => item && next.set(item.id, item));
        return next;
      });
    });
    return () => {
      current = false;
    };
  }, [urns]);

  const paths = useMemo(() => files.assets.map($ => $.path), [files]);
  const rigged = useRiggedWearableModels(paths);
  const wearablePaths = useMemo(
    () => [...paths.filter(isSceneWearablePath), ...rigged.keys()],
    [paths, rigged],
  );
  const thumbnails = useSceneThumbnails(wearablePaths);

  const rows = useMemo(
    () =>
      toWearableRows(wearables, resolved).map(row =>
        row.source === 'scene' ? { ...row, thumbnail: thumbnails.get(row.value) } : row,
      ),
    [wearablesKey, resolved, thumbnails],
  );
  const { groups, other } = useMemo(
    () => getSlotGroups(rows, { showFaceSlots: !isPlayer, pending }),
    [rows, isPlayer, pending],
  );
  const previewUrns = useMemo(
    () => getPreviewUrns(rows, bodyShape || DEFAULT_BODY_SHAPE),
    [rows, bodyShape],
  );

  const sceneWearables = useMemo<WearableItem[]>(() => {
    const named = paths.filter(isSceneWearablePath).map(path => ({
      id: path,
      name: getSceneWearableName(path),
      category: getSceneWearableCategory(path)!,
      source: 'scene' as const,
      thumbnail: thumbnails.get(path),
    }));
    const unnamed = [...rigged].map(([path, model]) => ({
      id: path,
      name: stem(path),
      category: model.suggestedCategory ?? 'upper_body',
      fitsAnySlot: !model.suggestedCategory,
      needsSlotName: true,
      source: 'scene' as const,
      thumbnail: thumbnails.get(path),
    }));
    return [...named, ...unnamed];
  }, [paths, rigged, thumbnails]);
  const sceneAnimations = useMemo<AnimationItem[]>(
    () =>
      paths
        .filter($ => /_emote\.glb$/i.test($))
        .map(path => ({ id: path, name: stem(path).replace(/_emote$/i, ''), source: 'scene' })),
    [paths],
  );
  const animation = useAnimation(value?.expressionTriggerId, sceneAnimations);

  const categoryOf = useCallback(
    (item: string): WearableCategory | undefined =>
      isWearableUrn(item)
        ? (resolved.get(item)?.category ?? rows.find($ => $.value === item)?.category)
        : getSceneWearableCategory(item),
    [resolved, rows],
  );

  const update = useCallback(
    (changes: Partial<PBAvatarShape>) => setValue({ ...valueRef.current!, ...changes }),
    [setValue],
  );

  const handleRemove = useCallback(async () => {
    sdk.operations.removeComponent(entity, AvatarShape);
    await sdk.operations.dispatch();
    analytics.track(Event.REMOVE_COMPONENT, { componentName: CoreComponents.AVATAR_SHAPE });
  }, [sdk, entity, AvatarShape]);

  const dropPending = useCallback(
    (category: WearableCategory) =>
      setPending(previous => {
        if (!previous.has(category)) return previous;
        const next = new Set(previous);
        next.delete(category);
        return next;
      }),
    [],
  );

  const putOn = useCallback(
    async (item: WearItem) => {
      const id = await wearItem(item, {
        copyToSlotName,
        read: () => valueRef.current?.wearables ?? [],
        write: list => update({ wearables: list }),
        categoryOf,
      });
      if (id && item.category) dropPending(item.category);
    },
    [copyToSlotName, update, categoryOf, dropPending],
  );

  const clearSlot = (category: WearableCategory) => {
    update({ wearables: removeCategory(valueRef.current?.wearables ?? [], category, categoryOf) });
    dropPending(category);
  };

  // A slot added from a + menu gets a random base item to start from, and its picker opens.
  const addSlot = async (category: WearableCategory, anchor: HTMLElement | null) => {
    setPending(previous => new Set(previous).add(category));
    if (anchor) setFlyout({ kind: 'wearable', category, anchor });
    // once its row is drawn, the picker sits beside it
    requestAnimationFrame(() => {
      const row = dropRef.current?.querySelector<HTMLElement>(`[data-slot="${category}"]`);
      if (row) setFlyout(open => (open?.kind === 'wearable' ? { ...open, anchor: row } : open));
    });
    try {
      const choices = (await fetchBaseWearables()).filter(
        $ => $.category === category && fitsBodyShape($, bodyShape),
      );
      const pick = choices[Math.floor(Math.random() * choices.length)];
      if (pick) await putOn({ id: pick.id, category });
    } catch {
      // the row waits, empty, for a choice from the picker
    }
  };

  const playAnimation = (emote: string | undefined) =>
    update({
      expressionTriggerId: emote,
      expressionTriggerTimestamp: emote
        ? nextExpressionTimestamp(valueRef.current?.expressionTriggerTimestamp)
        : undefined,
    });

  const [{ isOver, canDrop }, drop] = useDrop(
    () => ({
      accept: [DropTypesEnum.LocalAsset],
      canDrop: ({ value: path, context }: LocalAssetDrop) => {
        const node = context.tree.get(path);
        return (
          isLocalAsset(node) &&
          (isWearableAsset(node.asset) || (!isPlayer && isEmoteAsset(node.asset)))
        );
      },
      drop: ({ value: path, context }: LocalAssetDrop) => {
        const node = context.tree.get(path);
        if (!isLocalAsset(node)) return;
        const { asset } = node;
        if (isEmoteAsset(asset)) {
          playAnimation(asset.builtInEmote ? asset.builtInEmote.name : withAssetDir(asset.src));
          return;
        }
        if (!isWearableAsset(asset)) return;
        const file = withAssetDir(asset.src);
        const named = getSceneWearableCategory(file);
        const suggested = asset.riggedWearable?.suggestedCategory;
        if (named) {
          void putOn({ id: file, category: named });
        } else if (suggested) {
          void putOn({ id: file, category: suggested, needsSlotName: true });
        } else if (dropRef.current) {
          // a rigged model that names no slot: it is offered in every slot's picker
          setFlyout({ kind: 'wearable', category: 'upper_body', anchor: dropRef.current });
        }
      },
      collect: monitor => ({ isOver: monitor.isOver(), canDrop: monitor.canDrop() }),
    }),
    [putOn, isPlayer],
  );

  if (!hasAvatarShape || !value) return null;

  const hasSceneWearables = rows.some($ => $.source === 'scene');
  const setColor = (field: ColorKey, hex: string | undefined) =>
    update({ [field]: hex ? toColor3(hex) : undefined });
  const colorProps = (field: ColorKey, variant: 'field' | 'swatch') => {
    const color: Color3 | undefined = value[field];
    return {
      label: COLOR_LABELS[field],
      value: color ? toHex(color).toUpperCase() : undefined,
      fallback: toHex(COLOR_DEFAULTS[field]).toUpperCase(),
      onChange: (hex: string) => setColor(field, hex),
      // on the Player an unset colour is each visitor's own
      onReset: isPlayer ? () => setColor(field, undefined) : undefined,
      unsetText: isPlayer ? 'Profile' : undefined,
      variant,
    };
  };
  const openWearable = (category: WearableCategory) => (event: React.MouseEvent<HTMLElement>) =>
    setFlyout({
      kind: 'wearable',
      category,
      anchor: (event.currentTarget.closest('[data-flyout-anchor]') ??
        event.currentTarget) as HTMLElement,
    });
  const flyoutCategory = flyout?.kind === 'wearable' ? flyout.category : undefined;
  const flyoutWorn = flyoutCategory
    ? groups.flatMap($ => $.slots).find($ => $.category === flyoutCategory)?.worn
    : undefined;
  const flyoutColor = flyoutCategory ? SLOT_COLORS[flyoutCategory] : undefined;

  return (
    <Container
      label="Avatar Shape"
      className="AvatarShape"
      initialOpen={initialOpen}
      rightContent={
        <InfoTooltip
          text={
            isPlayer
              ? "Changes how each visitor's avatar looks while they are in this scene. Only they see the change."
              : 'Draws an avatar on this entity, for example an NPC. Dress it with wearables from the scene, the base avatars or the catalog.'
          }
          link={
            isPlayer
              ? 'https://docs.decentraland.org/creator/sdk7/interactivity/avatars/scene-wearables/'
              : 'https://docs.decentraland.org/creator/sdk7/interactivity/avatars/npc-avatars/'
          }
          type="help"
        />
      }
      component={AvatarShape}
      entity={entity}
      onRemoveContainer={handleRemove}
    >
      <div className={styles.panel}>
        {isPlayer ? (
          <p className={styles.callout}>
            Each visitor keeps their own look in every field you leave unset. Only they see the
            change, and only while they are in this scene. To dress the other players too, write
            Avatar Shape on their entities from code.
          </p>
        ) : (
          <>
            <div className={styles.preview}>
              <WearablePreview
                id={`avatar-shape-preview-${entity}`}
                urns={previewUrns}
                bodyShape={bodyShape as React.ComponentProps<typeof WearablePreview>['bodyShape']}
                skin={toPreviewColor(value.skinColor, DEFAULT_SKIN_COLOR)}
                hair={toPreviewColor(value.hairColor, DEFAULT_HAIR_COLOR)}
                eyes={toPreviewColor(value.eyeColor, DEFAULT_EYE_COLOR)}
                disableBackground
                disableDefaultWearables
              />
            </div>
            {hasSceneWearables && (
              <p className={styles.hint}>
                Scene wearables are not in this preview; the viewport shows them.
              </p>
            )}
            <TextField
              className={styles.nameTag}
              label={
                <span className={styles.fieldLabel}>
                  Name Tag
                  <InfoTooltip
                    text="The name shown over the avatar. Explorers add # and the last four characters of the avatar's ID after it."
                    type="help"
                  />
                </span>
              }
              value={value.name ?? ''}
              placeholder="NPC"
              rightLabel={<span className={styles.suffix}>{getNametagSuffix(value.id)}</span>}
              onChange={event => update({ name: event.target.value || undefined })}
            />
          </>
        )}

        <div className={styles.pair}>
          <div className={styles.pairCell}>
            <span className={styles.fieldLabel}>Body Shape</span>
            <BodyShapeToggle
              value={bodyShape}
              options={
                isPlayer
                  ? [
                      { urn: '', label: 'Profile', title: "Each visitor's own" },
                      ...BODY_SHAPE_OPTIONS,
                    ]
                  : BODY_SHAPE_OPTIONS
              }
              onChange={urn =>
                update({
                  bodyShape: urn || undefined,
                  // the base outfit differs per body shape
                  wearables: urn ? swapBaseOutfit(wearables, urn) : wearables,
                })
              }
            />
          </div>
          <div className={styles.pairCell}>
            <span className={styles.fieldLabel}>Skin Colour</span>
            <ColorSwatch {...colorProps('skinColor', 'field')} />
          </div>
        </div>

        <div
          ref={node => {
            drop(node);
            dropRef.current = node;
          }}
          className={styles.dropZone}
          data-drop={canDrop ? (isOver ? 'over' : 'ready') : undefined}
        >
          <div className={styles.sectionHead}>
            <span className={styles.sectionTitle}>Wearables</span>
          </div>
          <p className={styles.hint}>
            {isPlayer
              ? "Drop a wearable from Local Assets here to apply it. Leave the list empty to keep each visitor's own wearables; a list replaces all of them."
              : 'Drop a wearable or emote from Local Assets here to apply them.'}
          </p>

          {groups.map(group => (
            <section
              key={group.id}
              className={styles.group}
              aria-label={group.label}
            >
              <div className={styles.groupHead}>
                <span className={styles.groupTitle}>{group.label}</span>
                <CategoryMenu
                  groupLabel={group.label}
                  categories={group.addable}
                  onAdd={category => void addSlot(category, dropRef.current)}
                />
              </div>
              {group.slots.map(slot => {
                const worn = slot.worn;
                const base = slot.mandatory ? resolved.get(outfit[slot.category] ?? '') : undefined;
                const color = SLOT_COLORS[slot.category];
                return (
                  <WearableSlotRow
                    key={slot.category}
                    category={slot.category}
                    label={slot.label}
                    name={worn?.name ?? base?.name ?? (slot.mandatory ? 'Default' : 'Choose one')}
                    thumbnail={worn?.thumbnail ?? base?.thumbnail}
                    warning={
                      worn && isOtherCreatorsWearable(worn) ? OTHER_CREATOR_WARNING : undefined
                    }
                    active={flyoutCategory === slot.category}
                    swatch={
                      color && SWATCH_SLOTS.includes(slot.category) ? (
                        <ColorSwatch {...colorProps(color, 'swatch')} />
                      ) : undefined
                    }
                    onOpen={openWearable(slot.category)}
                    onRemove={slot.mandatory ? undefined : () => clearSlot(slot.category)}
                    removeLabel={`Remove the ${slot.label.toLowerCase()}`}
                  />
                );
              })}
            </section>
          ))}

          {other.length > 0 && (
            <section
              className={styles.group}
              aria-label="Not worn"
            >
              <div className={styles.groupHead}>
                <span className={styles.groupTitle}>Not worn</span>
              </div>
              {other.map(row => (
                <WearableSlotRow
                  key={`${row.index}-${row.value}`}
                  category={row.category}
                  label={
                    row.replacedBy
                      ? `${row.categoryLabel} · replaced by ${row.replacedBy}`
                      : row.categoryLabel
                  }
                  name={row.name}
                  thumbnail={row.thumbnail}
                  onOpen={
                    row.category
                      ? openWearable(row.category)
                      : event =>
                          setFlyout({
                            kind: 'wearable',
                            category: 'upper_body',
                            anchor: event.currentTarget,
                          })
                  }
                  onRemove={() =>
                    update({
                      wearables: removeWearableAt(valueRef.current?.wearables ?? [], row.index),
                    })
                  }
                />
              ))}
            </section>
          )}

          {isPlayer && wearables.length > MAX_WEARABLES && (
            <p
              className={styles.warning}
              role="status"
            >
              Explorers use up to {MAX_WEARABLES} wearables on a player. Remove the ones the avatar
              doesn't wear.
            </p>
          )}

          <SwitchField
            label={
              <>
                Show only wearables
                <InfoTooltip
                  text="Hides the skin, hair and face, so only the wearables show: for costumes, mascots and robots."
                  type="help"
                />
              </>
            }
            checked={!!value.showOnlyWearables}
            onChange={checked => update({ showOnlyWearables: checked })}
          />
          {!isPlayer && (
            <SwitchField
              label={
                <>
                  Show talking bubble
                  <InfoTooltip
                    text="Shows the voice chat icon over the avatar, as if it were talking."
                    type="help"
                  />
                </>
              }
              checked={!!value.talking}
              onChange={checked => update({ talking: checked })}
            />
          )}

          {!isPlayer && (
            <>
              <hr className={styles.divider} />
              <div className={styles.sectionHead}>
                <span className={styles.sectionTitle}>
                  Animation
                  <InfoTooltip
                    text="The animation the avatar plays when the scene starts: a built-in one, an animation file from the scene (drop one here from Local Assets) or a published emote. Play again replays it."
                    type="help"
                  />
                </span>
                <button
                  type="button"
                  className={styles.addButton}
                  aria-label="Choose an animation"
                  title="Choose an animation"
                  data-flyout-anchor
                  onClick={event => setFlyout({ kind: 'animation', anchor: event.currentTarget })}
                >
                  <AddIcon aria-hidden="true" />
                </button>
              </div>
              {value.expressionTriggerId && (
                <WearableSlotRow
                  label="Plays"
                  name={animation?.name ?? value.expressionTriggerId}
                  thumbnail={animation?.thumbnail}
                  icon={<EmoteIcon aria-hidden="true" />}
                  active={flyout?.kind === 'animation'}
                  actions={
                    <button
                      type="button"
                      className={styles.slotAction}
                      aria-label="Play again"
                      title="Play again"
                      onClick={() =>
                        update({
                          expressionTriggerTimestamp: nextExpressionTimestamp(
                            valueRef.current?.expressionTriggerTimestamp,
                          ),
                        })
                      }
                    >
                      <ReplayIcon aria-hidden="true" />
                    </button>
                  }
                  onOpen={event => setFlyout({ kind: 'animation', anchor: event.currentTarget })}
                  onRemove={() => playAnimation(undefined)}
                  removeLabel="Remove the animation"
                />
              )}
            </>
          )}
        </div>
      </div>

      <WearableFlyout
        open={flyout?.kind === 'wearable'}
        anchor={flyout?.anchor ?? null}
        category={flyoutCategory ?? 'upper_body'}
        bodyShape={bodyShape}
        wornId={flyoutWorn?.value}
        mandatory={!!flyoutCategory && FACE_SLOTS.includes(flyoutCategory)}
        sceneWearables={sceneWearables}
        color={flyoutColor ? <ColorSwatch {...colorProps(flyoutColor, 'field')} /> : undefined}
        onSelect={item => void putOn(item)}
        onClear={() => flyoutCategory && clearSlot(flyoutCategory)}
        onClose={() => {
          // a slot added from a + menu and left without an item goes away
          if (flyoutCategory && !flyoutWorn) dropPending(flyoutCategory);
          setFlyout(null);
        }}
      />
      {!isPlayer && (
        <AnimationFlyout
          open={flyout?.kind === 'animation'}
          anchor={flyout?.anchor ?? null}
          value={value.expressionTriggerId}
          sceneAnimations={sceneAnimations}
          onSelect={playAnimation}
          onClose={() => setFlyout(null)}
        />
      )}
    </Container>
  );
});
