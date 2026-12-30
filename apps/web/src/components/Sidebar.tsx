import { useState, type ReactNode } from 'react';
import { BrandLogo } from './BrandLogo.tsx';
import { ThemeToggle } from './ThemeToggle.tsx';
import { ViewModeToggle } from './ViewModeToggle.tsx';
import { PrerequisiteChecklist } from './PrerequisiteChecklist.tsx';

export type MainView =
  | 'dashboard'
  | 'labs'
  | 'practice'
  | 'session'
  | 'plan'
  | 'calendar'
  | 'prediction'
  | 'insight'
  | 'mapping'
  | 'knowledge'
  | 'progress'
  | 'history'
  | 'changelog'
  | 'settings'
  | 'admin';

export type SidebarTab = MainView;

interface SidebarProps {
  active: MainView;
  onSelect: (view: MainView) => void;
  /** Mobile drawer open state (ignored on lg+ where it's always visible). */
  mobileOpen: boolean;
  onCloseMobile: () => void;
  onOpenCommandPalette?: () => void;
  showAdmin?: boolean;
}

const NAV_ITEMS: { id: MainView; label: string; icon: ReactNode }[] = [
  {
    id: 'dashboard',
    label: 'Dashboard',
    icon: (
      <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.75} strokeLinecap="round" strokeLinejoin="round" className="h-4 w-4">
        <rect x="3" y="3" width="7" height="7" rx="1.5" />
        <rect x="14" y="3" width="7" height="7" rx="1.5" />
        <rect x="3" y="14" width="7" height="7" rx="1.5" />
        <rect x="14" y="14" width="7" height="7" rx="1.5" />
      </svg>
    ),
  },
  {
    id: 'labs',
    label: 'Labs',
    icon: (
      <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.75} strokeLinecap="round" strokeLinejoin="round" className="h-4 w-4">
        <path d="M9 3h6" />
        <path d="M10 3v6.2L5.2 18a2 2 0 0 0 1.8 3h10a2 2 0 0 0 1.8-3L14 9.2V3" />
        <path d="M7.5 15h9" />
      </svg>
    ),
  },
  {
    id: 'practice',
    label: 'Practice',
    icon: (
      <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.75} strokeLinecap="round" strokeLinejoin="round" className="h-4 w-4">
        <path d="M9 6h11M9 12h11M9 18h11" />
        <path d="M4 6l1 1 2-2M4 12l1 1 2-2M4 18l1 1 2-2" />
      </svg>
    ),
  },
  {
    id: 'session',
    label: 'Session',
    icon: (
      <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.75} strokeLinecap="round" strokeLinejoin="round" className="h-4 w-4">
        <rect x="3" y="4" width="18" height="14" rx="2" />
        <path d="M8 21h8M12 18v3" />
      </svg>
    ),
  },
  {
    id: 'plan',
    label: 'Plan Path',
    icon: (
      <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.75} strokeLinecap="round" strokeLinejoin="round" className="h-4 w-4">
        <circle cx="6" cy="19" r="2" />
        <circle cx="18" cy="5" r="2" />
        <path d="M8 19h6a4 4 0 0 0 0-8H9a4 4 0 0 1 0-8h6" />
      </svg>
    ),
  },
  {
    id: 'calendar',
    label: 'Calendar Planner Exam',
    icon: (
      <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.75} strokeLinecap="round" strokeLinejoin="round" className="h-4 w-4">
        <rect x="3" y="4" width="18" height="18" rx="2" />
        <path d="M16 2v4M8 2v4M3 10h18" />
        <path d="M8 14h.01M12 14h.01M16 14h.01M8 18h.01M12 18h.01" />
      </svg>
    ),
  },
  {
    id: 'prediction',
    label: 'Score Prediction',
    icon: (
      <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.75} strokeLinecap="round" strokeLinejoin="round" className="h-4 w-4">
        <circle cx="12" cy="12" r="9" />
        <path d="M12 12l4-4" />
        <path d="M8.5 16.5a5 5 0 0 1 7 0" />
      </svg>
    ),
  },
  {
    id: 'insight',
    label: 'Insight',
    icon: (
      <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.75} strokeLinecap="round" strokeLinejoin="round" className="h-4 w-4">
        <path d="M4 19V13" />
        <path d="M10 19V8" />
        <path d="M16 19V10" />
        <path d="M22 19H2" />
      </svg>
    ),
  },
  {
    id: 'mapping',
    label: 'Mapping',
    icon: (
      <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.75} strokeLinecap="round" strokeLinejoin="round" className="h-4 w-4">
        <rect x="3" y="4" width="18" height="4" rx="1" />
        <rect x="3" y="10" width="10" height="4" rx="1" />
        <rect x="15" y="10" width="6" height="4" rx="1" />
        <rect x="3" y="16" width="18" height="4" rx="1" />
      </svg>
    ),
  },
  {
    id: 'knowledge',
    label: 'Knowledge reading',
    icon: (
      <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.75} strokeLinecap="round" strokeLinejoin="round" className="h-4 w-4">
        <path d="M4 19.5A2.5 2.5 0 0 1 6.5 17H20" />
        <path d="M6.5 2H20v20H6.5A2.5 2.5 0 0 1 4 19.5v-15A2.5 2.5 0 0 1 6.5 2z" />
      </svg>
    ),
  },
  {
    id: 'progress',
    label: 'Progress',
    icon: (
      <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.75} strokeLinecap="round" strokeLinejoin="round" className="h-4 w-4">
        <path d="M3 17l5-5 4 4 8-8" />
        <path d="M15 8h5v5" />
      </svg>
    ),
  },
  {
    id: 'history',
    label: 'History',
    icon: (
      <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.75} strokeLinecap="round" strokeLinejoin="round" className="h-4 w-4">
        <circle cx="12" cy="12" r="9" />
        <path d="M12 7v5l3.2 2" />
      </svg>
    ),
  },
  {
    id: 'changelog',
    label: 'Changelog',
    icon: (
      <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.75} strokeLinecap="round" strokeLinejoin="round" className="h-4 w-4">
        <path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z" />
        <path d="M14 2v6h6" />
        <path d="M16 13H8" />
        <path d="M16 17H8" />
      </svg>
    ),
  },
  {
    id: 'settings',
    label: 'Usage & Settings',
    icon: (
      <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.75} strokeLinecap="round" strokeLinejoin="round" className="h-4 w-4">
        <path d="M4 7h9M17 7h3M4 17h3M11 17h9" />
        <circle cx="14" cy="7" r="2" />
        <circle cx="10" cy="17" r="2" />
      </svg>
    ),
  },
  {
    id: 'admin',
    label: 'Admin Console',
    icon: (
      <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.75} strokeLinecap="round" strokeLinejoin="round" className="h-4 w-4">
        <path d="M12 3l8 4v5c0 5-3.5 8-8 9-4.5-1-8-4-8-9V7l8-4z" /><path d="M9 12l2 2 4-4" />
      </svg>
    ),
  },
];

const NAV_GROUPS: { label: string; items: MainView[] }[] = [
  { label: 'Overview', items: ['dashboard'] },
  { label: 'Study & Practice', items: ['labs', 'practice', 'session', 'knowledge'] },
  { label: 'Planning & Insights', items: ['plan', 'calendar', 'prediction', 'insight', 'progress', 'history'] },
  { label: 'Workspace', items: ['mapping', 'changelog', 'settings', 'admin'] },
];

/**
 * App-shell navigation. Persistent vertical rail on `lg+`, slide-in drawer with a
 * backdrop below that. Both render the same nav content.
 */
export function Sidebar({ active, onSelect, mobileOpen, onCloseMobile, onOpenCommandPalette, showAdmin = false }: SidebarProps) {
  const [collapsed, setCollapsed] = useState(false);

  const renderContent = (isDesktop: boolean) => (
    <div className={`flex h-full flex-col ${isDesktop && collapsed ? 'w-16' : 'min-w-[15rem]'}`}>
      <div className={`flex h-12 shrink-0 items-center justify-between gap-2 border-b border-ink-line ${isDesktop && collapsed ? 'px-2' : 'px-4'}`}>
        <BrandLogo size="md" variant={isDesktop && collapsed ? 'mark' : 'full'} />
        {isDesktop ? (
          <button
            type="button"
            onClick={() => setCollapsed(!collapsed)}
            aria-label={collapsed ? 'Expand navigation' : 'Collapse navigation'}
            title={collapsed ? 'Expand navigation' : 'Collapse navigation'}
            className="grid h-6 w-6 place-items-center rounded text-inv-muted transition-colors hover:bg-white/5 hover:text-inv"
          >
            <svg
              aria-hidden
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              strokeWidth={1.75}
              strokeLinecap="round"
              strokeLinejoin="round"
              className="h-4 w-4"
            >
              <path d={collapsed ? 'M9 18l6-6-6-6' : 'M15 18l-6-6 6-6'} />
            </svg>
          </button>
        ) : null}
      </div>
      {onOpenCommandPalette ? (
        <div className={`px-3 pt-3 ${isDesktop && collapsed ? 'px-2' : ''}`}>
          <button
            type="button"
            onClick={onOpenCommandPalette}
            className="flex w-full items-center justify-between gap-2 rounded-md border border-ink-line bg-ink px-2.5 py-1.5 text-[12px] text-inv-muted transition-colors hover:border-inv-muted hover:text-inv focus-visible:outline-2 focus-visible:outline-green"
          >
            <span className={isDesktop && collapsed ? 'sr-only' : 'truncate'}>Quick jump…</span>
            <kbd className={`${isDesktop && collapsed ? 'sr-only' : ''} rounded border border-ink-line bg-ink-2 px-1.5 py-0.5 font-mono text-[10px] text-inv-muted`}>
              ⌘K
            </kbd>
          </button>
        </div>
      ) : null}
      <NavList active={active} onSelect={onSelect} compact={isDesktop && collapsed} showAdmin={showAdmin} />
      <div className={`mt-auto space-y-2.5 border-t border-ink-line p-3 ${isDesktop && collapsed ? 'hidden' : ''}`}>
        <PrerequisiteChecklist />
        <ViewModeToggle />
        <ThemeToggle />
      </div>
    </div>
  );

  return (
    <>
      {/* Desktop sticky & collapsible rail */}
      <aside
        aria-hidden={collapsed}
        className={`hidden shrink-0 bg-ink-2 transition-[width] duration-200 ease-out lg:sticky lg:top-0 lg:flex lg:h-screen lg:flex-col ${
          collapsed ? 'w-16 border-r border-ink-line' : 'w-60 border-r border-ink-line'
        }`}
      >
        {renderContent(true)}
      </aside>

      {/* Mobile drawer: always mounted, toggled via transform/opacity for a smooth slide. */}
      <div
        className={`fixed inset-0 z-50 lg:hidden ${mobileOpen ? '' : 'pointer-events-none'}`}
        aria-hidden={!mobileOpen}
      >
        <div
          onClick={onCloseMobile}
          className={`absolute inset-0 bg-black/60 transition-opacity duration-200 ${
            mobileOpen ? 'opacity-100' : 'opacity-0'
          }`}
        />
        <div
          className={`absolute inset-y-0 left-0 w-60 border-r border-ink-line bg-ink-2 shadow-lift transition-transform duration-300 ease-out ${
            mobileOpen ? 'translate-x-0' : '-translate-x-full'
          }`}
        >
          {renderContent(false)}
        </div>
      </div>
    </>
  );
}

function NavList({ active, onSelect, compact, showAdmin }: { active: MainView; onSelect: (view: MainView) => void; compact: boolean; showAdmin: boolean }) {
  return (
    <nav aria-label="Main" className={`flex min-h-0 flex-1 flex-col overflow-y-auto ${compact ? 'gap-1 p-2' : 'gap-2 p-3'}`}>
      {NAV_GROUPS.map((group) => <div key={group.label} className="space-y-0.5">
        <h2 className={`px-3 pb-1 pt-2 text-[10px] font-semibold uppercase tracking-[0.14em] text-inv-muted ${compact ? 'sr-only' : ''}`}>{group.label}</h2>
        {group.items.filter((id) => id !== 'admin' || showAdmin).map((id) => {
        const item = NAV_ITEMS.find((candidate) => candidate.id === id)!;
        const isActive = item.id === active;
        return (
          <button
            key={item.id}
            type="button"
            aria-current={isActive ? 'page' : undefined}
            onClick={() => onSelect(item.id)}
            title={compact ? item.label : undefined}
            className={`group relative flex items-center rounded-md text-[13px] font-medium transition-colors ${compact ? 'justify-center px-2 py-2.5' : 'gap-2.5 px-3 py-2'} ${
              isActive ? 'bg-ink-3 text-inv' : 'text-inv-muted hover:bg-white/5 hover:text-inv'
            }`}
          >
            <span
              aria-hidden
              className={`absolute left-0 top-1/2 h-4 w-0.5 -translate-y-1/2 rounded-full bg-green transition-opacity ${
                isActive ? 'opacity-100' : 'opacity-0'
              }`}
            />
            <span className={isActive ? 'text-green' : 'text-inv-muted transition-colors group-hover:text-inv'}>
              {item.icon}
            </span>
            <span className={compact ? 'sr-only' : undefined}>{item.label}</span>
          </button>
        );
      })}</div>)}
    </nav>
  );
}
