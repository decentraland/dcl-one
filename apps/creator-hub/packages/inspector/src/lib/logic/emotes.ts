import { t } from '../i18n';

/**
 * The explorers' built-in animations, by the bare names a scene plays them with
 * (`AvatarShape.expressionTriggerId`, the Play animation action). They are the emotes of the
 * `urn:decentraland:off-chain:base-emotes` and `urn:decentraland:off-chain:base-scene-emotes`
 * collections; the names are case sensitive.
 *
 * The Bevy explorer plays a bare name only when it is letters and digits
 * (`crates/avatar/src/lib.rs`, the AvatarShape emote), so every name here must be one.
 */
export const BUILT_IN_EMOTES: { value: string; label: string }[] = [
  { value: 'wave', label: t('Wave') },
  { value: 'fistpump', label: t('Fist pump') },
  { value: 'robot', label: t('Robot') },
  { value: 'raiseHand', label: t('Raise hand') },
  { value: 'clap', label: t('Clap') },
  { value: 'money', label: t('Money') },
  { value: 'kiss', label: t('Kiss') },
  { value: 'tik', label: t('Tik') },
  { value: 'hammer', label: t('Hammer') },
  { value: 'tektonik', label: t('Tektonik') },
  { value: 'dontsee', label: t("Don't see") },
  { value: 'handsair', label: t('Hands in the air') },
  { value: 'shrug', label: t('Shrug') },
  { value: 'disco', label: t('Disco') },
  { value: 'dab', label: t('Dab') },
  { value: 'headexplode', label: t('Head explode') },
  { value: 'buttonDown', label: t('Press a button down') },
  { value: 'buttonFront', label: t('Press a button in front') },
  { value: 'getHit', label: t('Get hit') },
  { value: 'knockOut', label: t('Knock out') },
  { value: 'lever', label: t('Pull a lever') },
  { value: 'openChest', label: t('Open a chest') },
  { value: 'openDoor', label: t('Open a door') },
  { value: 'punch', label: t('Punch') },
  { value: 'push', label: t('Push') },
  { value: 'swingWeaponOneHand', label: t('Swing a weapon, one hand') },
  { value: 'swingWeaponTwoHands', label: t('Swing a weapon, two hands') },
  { value: 'throw', label: t('Throw') },
  { value: 'sittingChair1', label: t('Sitting on a chair 1') },
  { value: 'sittingChair2', label: t('Sitting on a chair 2') },
  { value: 'sittingGround1', label: t('Sitting on the ground 1') },
  { value: 'sittingGround2', label: t('Sitting on the ground 2') },
];
