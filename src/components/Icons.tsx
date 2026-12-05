import type { CSSProperties } from "react";
import {
  Aperture,
  ArrowLeftRight,
  Blend,
  BringToFront,
  Captions,
  Copy,
  Crop,
  Diamond,
  EllipsisVertical,
  Eraser,
  Eye,
  EyeOff,
  Film,
  FolderOpen,
  FolderSearch,
  Group,
  Hand,
  Import,
  Lock,
  LockOpen,
  type LucideIcon,
  Magnet,
  Maximize,
  Music,
  Pause,
  PencilLine,
  Play,
  Plus,
  Redo2,
  RotateCcw,
  Scissors,
  Search,
  SendToBack,
  Snowflake,
  Sparkles,
  Sticker,
  Trash2,
  Type,
  Undo2,
  Ungroup,
  Volume2,
  VolumeX,
  X,
} from "lucide-react";

/**
 * App icon set. Every icon is a lucide-react glyph with one shared stroke
 * weight, so the whole UI reads as one family. The exported names are stable;
 * components import these, never lucide directly.
 */
type IconProps = {
  size?: number;
  className?: string;
  style?: CSSProperties;
};

const STROKE = 1.75;

function make(Icon: LucideIcon, opts: { filled?: boolean } = {}) {
  function AppIcon({ size = 15, className, style }: IconProps) {
    return (
      <Icon
        size={size}
        strokeWidth={STROKE}
        absoluteStrokeWidth={false}
        className={className}
        style={style}
        fill={opts.filled ? "currentColor" : "none"}
        aria-hidden
      />
    );
  }
  AppIcon.displayName = `Icon(${Icon.displayName ?? "lucide"})`;
  return AppIcon;
}

export const IconTrash = make(Trash2);
export const IconSplit = make(Scissors);
export const IconCopy = make(Copy);
export const IconReverse = make(ArrowLeftRight);
export const IconFreeze = make(Snowflake);
export const IconImport = make(Import);
export const IconAdd = make(Plus);
export const IconText = make(Type);
export const IconAudio = make(Music);
export const IconMore = make(EllipsisVertical);
export const IconFolder = make(FolderOpen);
export const IconRename = make(PencilLine);
export const IconReveal = make(FolderSearch);
export const IconMedia = make(Film);
export const IconStickers = make(Sticker);
export const IconEffects = make(Sparkles);
export const IconTransitions = make(Blend);
export const IconCaptions = make(Captions);
export const IconFilters = make(Aperture);
export const IconLock = make(Lock);
export const IconUnlock = make(LockOpen);
export const IconEye = make(Eye);
export const IconEyeOff = make(EyeOff);
export const IconMute = make(VolumeX);
export const IconVolume = make(Volume2);
export const IconUndo = make(Undo2);
export const IconRedo = make(Redo2);
export const IconCrop = make(Crop);
export const IconKeyframe = make(Diamond);
export const IconMagnet = make(Magnet);
export const IconFullscreen = make(Maximize);
export const IconRemoveBg = make(Eraser);
export const IconPlay = make(Play, { filled: true });
export const IconPause = make(Pause, { filled: true });
export const IconReset = make(RotateCcw);
export const IconBringForward = make(BringToFront);
export const IconSendBackward = make(SendToBack);
export const IconHand = make(Hand);
export const IconSearch = make(Search);
export const IconClose = make(X);
export const IconGroup = make(Group);
export const IconUngroup = make(Ungroup);
