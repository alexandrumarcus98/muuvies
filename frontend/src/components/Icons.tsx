// Shared UI icons backed by lucide-react with uniform stroke weight and a11y defaults.
import {
  Activity,
  Bell,
  Check,
  ChevronDown,
  CirclePlay,
  Copy,
  Download,
  Ellipsis,
  Info,
  List,
  Menu,
  Moon,
  PanelLeft,
  Play,
  Search,
  Shield,
  SlidersHorizontal,
  Sparkles,
  Sun,
  X,
  type LucideIcon,
} from 'lucide-react';

type IconProps = { className?: string };

const wrap = (Icon: LucideIcon) =>
  function WrappedIcon({ className }: IconProps) {
    return (
      <Icon
        size={16}
        strokeWidth={1.6}
        aria-hidden="true"
        focusable="false"
        className={className}
      />
    );
  };

export const MenuIcon = wrap(Menu);
export const CloseIcon = wrap(X);
export const SunIcon = wrap(Sun);
export const MoonIcon = wrap(Moon);
export const SearchIcon = wrap(Search);
export const FiltersIcon = wrap(SlidersHorizontal);
export const DensityIcon = wrap(List);
export const MoreIcon = wrap(Ellipsis);
export const SidebarIcon = wrap(PanelLeft);
export const BellIcon = wrap(Bell);
export const PlayCircleIcon = wrap(CirclePlay);
export const DownloadIcon = wrap(Download);
export const PulseIcon = wrap(Activity);
export const ShieldIcon = wrap(Shield);
export const ChevronDownIcon = wrap(ChevronDown);
export const SparklesIcon = wrap(Sparkles);
export const InfoIcon = wrap(Info);
export const CopyIcon = wrap(Copy);
export const CheckIcon = wrap(Check);
export const PlayIcon = wrap(Play);
