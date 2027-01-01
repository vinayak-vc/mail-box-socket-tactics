/**
 * Chat: the Room (everyone in this team) and one-to-one conversations.
 * Polls GET /api/chat?since=<last id> every 3 s while open and also refetches on CHAT_MESSAGE / PROFILE_CHANGED.
 * All text is rendered as plain React text (escaped); never as HTML.
 */
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { MessageCircle, Send } from 'lucide-react';
import { client } from '../api';
import { ChatMember, ChatMessage } from '../types';
import { formatDateTime, fullDateTime } from '../format';
import { useTheme } from '../theme/ThemeContext';
import { HouseEmblem } from '../theme/HouseEmblem';
import { isHouseId } from '../theme/houses';

const MAX_LEN = 2000;
const KEEP_MESSAGES = 2000;
const POLL_MS = 3000;
const ROOM = '__room__';

/** Which conversation a message belongs to, seen from `me` */
function conversationOf(m: ChatMessage, me: string): string {
  if (m.to === null || m.to === undefined) return ROOM;
  return m.from === me ? m.to : m.from;
}

export const ChatView: React.FC = () => {
  const { t } = useTheme();
  const [me, setMe] = useState<string>('host');
  const [members, setMembers] = useState<ChatMember[]>([]);
  const [messages, setMessages] = useState<ChatMessage[]>([]);
  const [loaded, setLoaded] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [selected, setSelected] = useState<string>(ROOM);
  const [draft, setDraft] = useState('');
  const [sending, setSending] = useState(false);
  const [sendError, setSendError] = useState<string | null>(null);
  // Newest message id read per conversation (for the unread counts)
  const [seen, setSeen] = useState<Record<string, number>>({});
  const [baseline, setBaseline] = useState<number | null>(null);

  const lastId = useRef(0);
  const inFlight = useRef(false);
  const listRef = useRef<HTMLDivElement>(null);

  const fetchNew = useCallback(async () => {
    if (inFlight.current) return;
    inFlight.current = true;
    try {
      const res = await client.getChat(lastId.current || undefined);
      setMe(res.me);
      setMembers(res.members);
      if (res.messages.length) {
        setMessages(prev => {
          const byId = new Map<number, ChatMessage>();
          prev.forEach(m => byId.set(m.id, m));
          res.messages.forEach(m => { if (typeof m.id === 'number') byId.set(m.id, m); });
          const merged = Array.from(byId.values()).sort((a, b) => a.id - b.id);
          return merged.length > KEEP_MESSAGES ? merged.slice(merged.length - KEEP_MESSAGES) : merged;
        });
        lastId.current = Math.max(lastId.current, ...res.messages.map(m => (typeof m.id === 'number' ? m.id : 0)));
      }
      // Messages that were already there when the chat opened do not count as unread
      setBaseline(b => (b === null ? lastId.current : b));
      setLoadError(null);
      setLoaded(true);
    } catch (err: any) {
      setLoadError(err?.message || 'Could not load the chat.');
      setLoaded(true);
    } finally {
      inFlight.current = false;
    }
  }, []);

  // Poll while open; refetch right away on live events
  useEffect(() => {
    fetchNew();
    const timer = setInterval(fetchNew, POLL_MS);
    const off = client.subscribe((eventType) => {
      if (eventType === 'CHAT_MESSAGE' || eventType === 'PROFILE_CHANGED') fetchNew();
    });
    return () => { clearInterval(timer); off(); };
  }, [fetchNew]);

  const others = useMemo(
    () => members.filter(m => m.member !== me).sort((a, b) => Number(b.online) - Number(a.online) || a.name.localeCompare(b.name)),
    [members, me]
  );
  const memberById = useMemo(() => new Map(members.map(m => [m.member, m])), [members]);

  const visible = useMemo(() => messages.filter(m => conversationOf(m, me) === selected), [messages, me, selected]);
  const newestInSelected = visible.length ? visible[visible.length - 1].id : 0;

  // Mark the open conversation as read
  useEffect(() => {
    if (newestInSelected && (seen[selected] || 0) < newestInSelected) setSeen(s => ({ ...s, [selected]: newestInSelected }));
  }, [newestInSelected, selected, seen]);

  const unread = useMemo(() => {
    const counts: Record<string, number> = {};
    if (baseline === null) return counts;
    for (const m of messages) {
      if (m.from === me || m.id <= baseline) continue;
      const c = conversationOf(m, me);
      if (c === selected || m.id <= (seen[c] || 0)) continue;
      counts[c] = (counts[c] || 0) + 1;
    }
    return counts;
  }, [messages, me, baseline, seen, selected]);

  // Keep the newest message in view
  useEffect(() => {
    const el = listRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [visible.length, selected]);

  const selectedMember = selected === ROOM ? null : memberById.get(selected) || null;
  const roomWord = t('chat.room', 'Room');
  const title = selected === ROOM
    ? t('chat.roomTitle', 'Room chat')
    : t('chat.dmTitle', 'Chat with {name}', { name: selectedMember?.name || selected });

  const send = async () => {
    const text = draft.trim();
    if (!text || sending) return;
    if (text.length > MAX_LEN) { setSendError(`A message can be at most ${MAX_LEN} characters.`); return; }
    setSending(true);
    setSendError(null);
    try {
      await client.sendChat(text, selected === ROOM ? null : selected);
      setDraft('');
      await fetchNew();
    } catch (err: any) {
      setSendError(err?.message || 'Could not send the message.');
    } finally {
      setSending(false);
    }
  };

  const onKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    // Enter sends, Shift+Enter makes a new line (not while an input method is composing text)
    if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
      e.preventDefault();
      send();
    }
  };

  const nameOf = (m: ChatMessage) => (m.from === me ? 'You' : memberById.get(m.from)?.name || m.fromName || m.from);
  const houseOf = (m: ChatMessage) => {
    const h = memberById.get(m.from)?.house ?? m.fromHouse;
    return isHouseId(h) ? h : null;
  };

  return (
    <div className="content-view">
      <div className="section-header">
        <div>
          <h2 className="section-title">
            <MessageCircle size={20} />
            <span>{t('page.chat', 'Chat')}</span>
          </h2>
          <p style={{ fontSize: '13px', color: 'var(--text-muted)', marginTop: '4px' }}>
            Talk with the people on the computers in this team. Pick {roomWord} for everyone, or a person for a one-to-one chat.
          </p>
        </div>
      </div>

      {loadError && (
        <div role="alert" style={{ padding: '8px 12px', marginBottom: '12px', background: 'var(--color-danger-bg)', color: 'var(--color-danger)', borderRadius: '6px', fontSize: '13px' }}>
          {loadError}
        </div>
      )}

      <div className="chat-layout">
        <nav className="chat-list" aria-label="Conversations">
          <button type="button" className={`chat-list-item ${selected === ROOM ? 'active' : ''}`} aria-current={selected === ROOM ? 'true' : undefined}
            onClick={() => setSelected(ROOM)}>
            <MessageCircle size={16} />
            <span className="chat-name">{roomWord}</span>
            {unread[ROOM] ? <span className="chat-unread" aria-label={`${unread[ROOM]} new`}>{unread[ROOM]}</span> : null}
          </button>
          <div className="chat-list-heading">People</div>
          {loaded && others.length === 0 && (
            <div style={{ padding: '6px 10px', fontSize: '12px', color: 'var(--text-muted)' }}>
              {t('chat.empty', 'Nobody else is in the Room yet. Computers that join this team show up here.')}
            </div>
          )}
          {others.map(m => (
            <button key={m.member} type="button" className={`chat-list-item ${selected === m.member ? 'active' : ''}`}
              aria-current={selected === m.member ? 'true' : undefined} onClick={() => setSelected(m.member)}
              title={m.label && m.label !== m.name ? `${m.name} (${m.label})` : m.name}>
              <span className={`chat-online-dot ${m.online ? 'online' : ''}`} aria-label={m.online ? 'online' : 'offline'} role="img" />
              {isHouseId(m.house) && <HouseEmblem house={m.house} size={18} />}
              <span className="chat-name">{m.name}</span>
              {unread[m.member] ? <span className="chat-unread" aria-label={`${unread[m.member]} new`}>{unread[m.member]}</span> : null}
            </button>
          ))}
        </nav>

        <section className="chat-main" aria-label={title}>
          <div className="chat-header">
            {selectedMember && isHouseId(selectedMember.house) && <HouseEmblem house={selectedMember.house} size={20} />}
            <span>{title}</span>
            {selectedMember && (
              <span style={{ fontSize: '12px', fontWeight: 400, color: 'var(--text-muted)' }}>{selectedMember.online ? 'online' : 'offline'}</span>
            )}
          </div>
          <div className="chat-messages" ref={listRef} role="log" aria-live="polite">
            {!loaded && <div style={{ color: 'var(--text-muted)', fontSize: '13px' }}>Loading...</div>}
            {loaded && visible.length === 0 && (
              <div style={{ color: 'var(--text-muted)', fontSize: '13px' }}>No messages yet. Say hello.</div>
            )}
            {visible.map(m => {
              const mine = m.from === me;
              const h = houseOf(m);
              return (
                <div key={m.id} className={`chat-msg ${mine ? 'mine' : ''}`}>
                  <div className="chat-msg-meta">
                    {h && <HouseEmblem house={h} size={14} label="" />}
                    <strong style={{ color: 'var(--text-secondary)' }}>{nameOf(m)}</strong>
                    <time dateTime={fullDateTime(m.at)} title={fullDateTime(m.at)}>{formatDateTime(m.at)}</time>
                  </div>
                  <div className="chat-msg-text">{m.text}</div>
                </div>
              );
            })}
          </div>
          <div className="chat-compose">
            <label htmlFor="chat-text" className="sr-only">
              Message
            </label>
            <textarea id="chat-text" className="form-input" rows={2} maxLength={MAX_LEN} value={draft} readOnly={sending}
              placeholder={selected === ROOM ? `Message the ${roomWord} (Enter sends, Shift+Enter for a new line)` : `Message ${selectedMember?.name || ''} (Enter sends, Shift+Enter for a new line)`}
              onChange={(e) => { setDraft(e.target.value); if (sendError) setSendError(null); }} onKeyDown={onKeyDown} />
            <div style={{ display: 'flex', alignItems: 'center', gap: '10px', justifyContent: 'flex-end', flexWrap: 'wrap' }}>
              {sendError && <span role="alert" style={{ color: 'var(--color-danger)', fontSize: '12px', marginRight: 'auto' }}>{sendError}</span>}
              {draft.length > MAX_LEN - 200 && (
                <span style={{ fontSize: '12px', color: draft.length >= MAX_LEN ? 'var(--color-warning)' : 'var(--text-muted)' }}>
                  {draft.length}/{MAX_LEN}
                </span>
              )}
              <button type="button" className="btn btn-primary btn-sm" onClick={send} disabled={sending || !draft.trim()}>
                <Send size={14} /><span>{sending ? 'Sending...' : 'Send'}</span>
              </button>
            </div>
          </div>
        </section>
      </div>
    </div>
  );
};
