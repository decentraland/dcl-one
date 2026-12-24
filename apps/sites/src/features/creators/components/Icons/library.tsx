import type { ComponentType, SVGProps } from 'react'
import {
  BackpackGenderFemale,
  BackpackGenderMale,
  BackpackGenderUnisex,
  ChatEmojisOff,
  GeneralAdd,
  GeneralAudioOff,
  GeneralAudioOn,
  GeneralCalendar,
  GeneralCamera,
  GeneralChat,
  GeneralCheck,
  GeneralCheckCircle,
  GeneralClock,
  GeneralClose,
  GeneralCopy,
  GeneralDelete,
  GeneralDownArrow,
  GeneralEditFilled,
  GeneralExternalLink,
  GeneralGallery,
  GeneralHelp,
  GeneralInfoButton,
  GeneralLeftArrow,
  GeneralLink,
  GeneralPlayers,
  GeneralPlayersFilled,
  GeneralRemove,
  GeneralReset,
  GeneralRightArrow,
  GeneralSmartItem,
  GeneralStarFilled,
  GeneralStop,
  GeneralStorage,
  GeneralSync,
  GeneralUpload,
  GeneralVideoCam,
  GeneralWarning,
  GeneralWarningError,
  type IconProps
} from '@dcl/one-ui'
import { cx } from '@/data/lib/creators/cx'
import type { MaterialIconProps } from './material/MaterialIcon'
import styles from './material/MaterialIcon.module.css'

/** A design system icon sized as the glyphs here are: a 1em square, by `fontSize`. */
function sized(Icon: ComponentType<IconProps>) {
  return function SizedIcon({
    fontSize = 'medium',
    className,
    width: _width,
    height: _height,
    ...props
  }: MaterialIconProps) {
    return (
      <Icon className={cx(styles.root, className)} data-font-size={fontSize} focusable="false" aria-hidden {...props} />
    )
  }
}

/** A design system icon whose size its parent may set; `size` until then. */
function drawnAt(Icon: ComponentType<IconProps>, size: number) {
  return function DrawnIcon({ width: _width, height: _height, ...props }: SVGProps<SVGSVGElement>) {
    return <Icon size={size} focusable="false" aria-hidden {...props} />
  }
}

export const AddIcon = sized(GeneralAdd)
export const RemoveIcon = sized(GeneralRemove)
export const CloseIcon = sized(GeneralClose)
export const CheckIcon = sized(GeneralCheck)
export const CheckCircleOutlineIcon = sized(GeneralCheckCircle)
export const EditIcon = sized(GeneralEditFilled)
export const OpenInNewIcon = sized(GeneralExternalLink)
export const ContentCopyIcon = sized(GeneralCopy)
export const LinkIcon = sized(GeneralLink)
export const SyncIcon = sized(GeneralSync)
export const RefreshIcon = sized(GeneralReset)
export const StopIcon = sized(GeneralStop)
export const StorageIcon = sized(GeneralStorage)
export const StarIcon = sized(GeneralStarFilled)
export const FemaleIcon = sized(BackpackGenderFemale)
export const MaleIcon = sized(BackpackGenderMale)
export const TransgenderIcon = sized(BackpackGenderUnisex)
export const VideocamOutlinedIcon = sized(GeneralVideoCam)
export const CameraAltIcon = sized(GeneralCamera)
export const CalendarTodayOutlinedIcon = sized(GeneralCalendar)
export const VolumeUpIcon = sized(GeneralAudioOn)
export const VolumeOffIcon = sized(GeneralAudioOff)
export const ReportProblemOutlinedIcon = sized(GeneralWarningError)
export const WarningAmberOutlinedIcon = sized(GeneralWarningError)
export const ErrorOutlineIcon = sized(GeneralWarning)
export const InfoOutlinedIcon = sized(GeneralInfoButton)
export const HelpOutlineIcon = sized(GeneralHelp)
export const PersonIcon = sized(GeneralPlayersFilled)
export const PersonOutlineIcon = sized(GeneralPlayers)
export const ChatBubbleOutlineIcon = sized(GeneralChat)
export const SentimentSatisfiedAltIcon = sized(ChatEmojisOff)
export const UploadFileOutlinedIcon = sized(GeneralUpload)
export const ArrowBackIosNewIcon = sized(GeneralLeftArrow)
export const ChevronLeftIcon = sized(GeneralLeftArrow)
export const ChevronRightIcon = sized(GeneralRightArrow)
export const ExpandMoreIcon = sized(GeneralDownArrow)
export const ClockIcon = drawnAt(GeneralClock, 14)
export const ImageIcon = drawnAt(GeneralGallery, 14)
export const SmartIcon = drawnAt(GeneralSmartItem, 18)
export const TrashIcon = drawnAt(GeneralDelete, 20)
