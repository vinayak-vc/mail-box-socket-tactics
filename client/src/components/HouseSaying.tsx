import React, { useEffect, useState } from 'react';
import { client } from '../api';
import { useTheme } from '../theme/ThemeContext';
import { HOUSE_SAYINGS } from '../theme/sayings';

/**
 * A short line in the sidebar footer (Hogwarts look only). It uses the owner's own quotes.txt on this computer when there is
 * one (GET /api/theme/quotes), otherwise the original sayings of the owner's house. A new line every minute.
 */
const HouseSaying: React.FC = () => {
  const { look, house } = useTheme();
  const [ownQuotes, setOwnQuotes] = useState<string[] | null>(null);
  const [index, setIndex] = useState(() => Math.floor(Math.random() * 1000));

  useEffect(() => {
    if (look !== 'hogwarts') return;
    let cancelled = false;
    client.getQuotes()
      .then((q) => { if (!cancelled) setOwnQuotes(q && q.length ? q : null); })
      .catch(() => { /* no quotes file (or an older server): the house sayings are used */ });
    return () => { cancelled = true; };
  }, [look]);

  useEffect(() => {
    if (look !== 'hogwarts') return;
    const timer = setInterval(() => setIndex((i) => i + 1), 60000);
    return () => clearInterval(timer);
  }, [look]);

  if (look !== 'hogwarts') return null;
  const lines = ownQuotes || (house ? HOUSE_SAYINGS[house.id] : null);
  if (!lines || !lines.length) return null;
  const line = lines[index % lines.length];
  return (
    <div className="sidebar-saying" title={line} style={{ fontStyle: 'italic', marginBottom: '6px', lineHeight: 1.4, color: 'var(--text-muted)' }}>
      “{line}”
    </div>
  );
};

export default HouseSaying;
