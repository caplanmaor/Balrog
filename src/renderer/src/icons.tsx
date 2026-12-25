import {
  Activity, ArrowLeft, Binary, Check, ChevronDown, ChevronRight, Circle, CircleAlert, CircleCheck, CircleDashed, CircleDot, CircleMinus, CircleStop, CircleUser, CircleX,
  Code, Copy, CornerDownLeft, Download, Eye, EyeOff, GitCompare, Globe, Hand, History, Layers, Link2, Maximize, Minus, Moon, Network, PanelLeft, Pencil, Play, Plus,
  RefreshCw, RotateCcw, Search, Send, Settings, ShieldAlert, Sparkles, StickyNote, Sun, Trash2, Users, Webhook, X, type LucideIcon,
} from 'lucide-react';

/** Every icon in the app, by the name the views use. All are Lucide, drawn at 16px in the current text colour. */
const ICONS: Record<string, LucideIcon> = {
  // Navigation
  agent: Sparkles, findings: ShieldAlert, traffic: Activity, sitemap: Network, history: History, sender: Send, bulk: Layers, access: Users,
  callbacks: Webhook, decoder: Binary, compare: GitCompare, settings: Settings,
  // Actions
  rename: Pencil, stop: CircleStop, reopen: RotateCcw, remove: Trash2, close: X, check: Check, copy: Copy, eye: Eye, 'eye-off': EyeOff, search: Search,
  sun: Sun, moon: Moon, panel: PanelLeft, down: ChevronDown, right: ChevronRight, back: ArrowLeft, plus: Plus, minus: Minus, fit: Maximize, retest: RefreshCw,
  export: Download, hand: Hand, play: Play, enter: CornerDownLeft, note: StickyNote,
  // Things
  globe: Globe, code: Code, link: Link2, user: CircleUser,
  // Status. Shape says how far a lead got; colour is kept for severity.
  's-confirmed': CircleCheck, 's-review': CircleAlert, 's-testing': CircleDot, 's-evidence': CircleDashed, 's-untested': Circle, 's-dead': CircleX, 's-dropped': CircleMinus,
};

export function Icon({ name, size = 16, className }: { name: string; size?: number; className?: string }) {
  const I = ICONS[name] ?? Circle;
  return <I aria-hidden="true" size={size} strokeWidth={1.75} className={className} />;
}

/** A square button that shows only an icon. The label is read by screen readers and shown on hover. */
export function IconButton({ icon, label, onClick, danger, on, size }: { icon: string; label: string; onClick: () => void; danger?: boolean; on?: boolean; size?: number }) {
  return <button className={`ibtn${danger ? ' danger' : ''}${on ? ' on' : ''}`} aria-label={label} title={label} aria-pressed={on} onClick={onClick}><Icon name={icon} size={size} /></button>;
}
