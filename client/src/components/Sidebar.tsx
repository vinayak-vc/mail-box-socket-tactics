import React from 'react';
import { Bot, Mail, BellRing, Activity, Settings, TrendingUp, LayoutGrid, Plug } from 'lucide-react';
import { SystemSnapshot } from '../types';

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

  // Monitoring-only navigation. The broker task queue, logs, usage and agent wizard views still exist
  // in the codebase but are not offered here.
  const navItems = [
    { id: 'progress', label: 'Progress', icon: TrendingUp },
    { id: 'needs-you', label: 'Needs You', icon: BellRing, badge: needsYouCount > 0 ? `${needsYouCount}` : undefined },
    { id: 'board', label: 'Board', icon: LayoutGrid, badge: (snapshot?.board?.taskCount || 0) > 0 ? `${snapshot?.board?.taskCount}` : undefined },
    { id: 'mailbox', label: 'Mailbox', icon: Mail, badge: totalMessagesCount ? `${totalMessagesCount}` : undefined },
    { id: 'agents', label: 'AI Agents', icon: Bot, badge: connectedAgentsCount ? `${connectedAgentsCount}` : undefined },
    { id: 'apps', label: 'Apps', icon: Plug },
    { id: 'timeline', label: 'Activity', icon: Activity },
    { id: 'settings', label: 'Settings', icon: Settings },
  ];

  return (
    <aside className="sidebar">
      <div className="sidebar-header">
        <div className="brand-icon">MST</div>
        <div className="brand-text">
          <h1>Control Center</h1>
          <span>Localhost</span>
        </div>
      </div>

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
        {snapshot?.appVersion ? <div>MailSocket {snapshot.appVersion}</div> : null}
        {snapshot?.broker.port ? <div>Broker: ws://{snapshot.broker.host || '127.0.0.1'}:{snapshot.broker.port}</div> : null}
        {(snapshot?.broker.httpPort || window.location.port) ? <div>HTTP API: :{snapshot?.broker.httpPort || window.location.port}</div> : null}
      </div>
    </aside>
  );
};
