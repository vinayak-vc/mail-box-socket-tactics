import React from 'react';
import HouseSaying from './HouseSaying';
import { Bot, Mail, BellRing, Activity, Settings, TrendingUp, LayoutGrid, Plug, MessageCircle } from 'lucide-react';
import { SystemSnapshot } from '../types';
import { useTheme } from '../theme/ThemeContext';
import { HouseEmblem } from '../theme/HouseEmblem';

export type NavTab = 
  | 'progress'
  | 'needs-you'
  | 'overview' 
  | 'agents' 
  | 'tasks' 
  | 'board'
  | 'mailbox' 
  | 'logs' 
  | 'timeline' 
  | 'ai-usage'
  | 'apps'
  | 'add-agent' 
  | 'chat'
  | 'settings';

interface SidebarProps {
  activeTab: NavTab;
  onTabChange: (tab: NavTab) => void;
  snapshot: SystemSnapshot | null;
}

export const Sidebar: React.FC<SidebarProps> = ({ activeTab, onTabChange, snapshot }) => {
  const connectedAgentsCount = snapshot?.agents.filter(a => a.connected).length || 0;
  const totalMessagesCount = snapshot?.mailbox.totalMessages || 0;

  const needsYouCount = snapshot?.needsYouCount || 0;
  const { look, house, character, t } = useTheme();

  // Monitoring-only navigation. The broker task queue, logs, usage and agent wizard views still exist
  // in the codebase but are not offered here.
  const navItems = [
    { id: 'progress', label: t('nav.progress', 'Progress'), icon: TrendingUp },
    { id: 'needs-you', label: t('nav.needs-you', 'Needs You'), icon: BellRing, badge: needsYouCount > 0 ? `${needsYouCount}` : undefined },
    { id: 'board', label: t('nav.board', 'Board'), icon: LayoutGrid, badge: (snapshot?.board?.taskCount || 0) > 0 ? `${snapshot?.board?.taskCount}` : undefined },
    { id: 'mailbox', label: t('nav.mailbox', 'Mailbox'), icon: Mail, badge: totalMessagesCount ? `${totalMessagesCount}` : undefined },
    { id: 'agents', label: t('nav.agents', 'AI Agents'), icon: Bot, badge: connectedAgentsCount ? `${connectedAgentsCount}` : undefined },
    { id: 'apps', label: t('nav.apps', 'Apps'), icon: Plug },
    { id: 'timeline', label: t('nav.timeline', 'Activity'), icon: Activity },
    { id: 'chat', label: t('nav.chat', 'Chat'), icon: MessageCircle },
    { id: 'settings', label: t('nav.settings', 'Settings'), icon: Settings },
  ];

  return (
    <aside className="sidebar">
      <div className="sidebar-header">
        <div className="brand-icon">MST</div>
        <div className="brand-text">
          <h1>{t('app.title', 'Control Center')}</h1>
          <span>Localhost</span>
        </div>
      </div>
      {look === 'hogwarts' && house && (
        <div className="sidebar-house">
          <HouseEmblem house={house.id} size={26} label="" />
          <span>{character ? `${character} of ${house.name}` : house.name}</span>
        </div>
      )}

      <nav className="sidebar-nav">
        {navItems.map((item) => {
          const Icon = item.icon;
          const isActive = activeTab === item.id;
          return (
            <button
              key={item.id}
              aria-current={isActive ? 'page' : undefined}
              className={`nav-item ${isActive ? 'active' : ''}`}
              onClick={() => onTabChange(item.id as NavTab)}
            >
              <Icon size={18} />
              <span>{item.label}</span>
              {item.badge && <span className="nav-badge">{item.badge}</span>}
            </button>
          );
        })}
      </nav>

      <div className="sidebar-footer">
        <HouseSaying />
        {snapshot?.appVersion ? <div>MailSocket {snapshot.appVersion}</div> : null}
        {snapshot?.broker.port ? <div>Broker: ws://{snapshot.broker.host || '127.0.0.1'}:{snapshot.broker.port}</div> : null}
        {(snapshot?.broker.httpPort || window.location.port) ? <div>HTTP API: :{snapshot?.broker.httpPort || window.location.port}</div> : null}
      </div>
    </aside>
  );
};
