/**
 * Settings > MailSocket on this computer > Look: Default / Hogwarts, plus this computer's house and character.
 * Every change is saved right away (PUT /api/profile).
 */
import React, { useState } from 'react';
import { Palette } from 'lucide-react';
import { client } from '../api';
import { HouseId, ThemeLook } from '../types';
import { useTheme } from '../theme/ThemeContext';
import { HouseEmblem } from '../theme/HouseEmblem';
import { isHouseId } from '../theme/houses';
import { CharacterSelect } from './HouseDialog';

export const LookCard: React.FC<{ onSaved: () => void }> = ({ onSaved }) => {
  const { profile, profileInfo, houses, cast, reloadProfileInfo } = useTheme();
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  // The saved profile (the snapshot's copy can lag a moment behind a save)
  const current = profileInfo?.profile ?? profile ?? null;
  const houseId = current?.house || null;
  const theme: ThemeLook = current?.theme === 'hogwarts' ? 'hogwarts' : 'default';
  const houseCast = houseId ? cast[houseId] || [] : [];

  const save = async (changes: { house?: HouseId; character?: string; theme?: ThemeLook }, done: string) => {
    setBusy(true);
    setError(null);
    setNote(null);
    try {
      await client.setProfile(changes);
      await reloadProfileInfo();
      onSaved();
      setNote(done);
    } catch (err: any) {
      setError(err?.message || 'Could not save. Try again.');
    } finally {
      setBusy(false);
    }
  };

  const houseName = (id: string | null) => houses.find(h => h.id === id)?.name || '';

  return (
    <div className="metric-card" style={{ gridColumn: '1 / -1' }}>
      <div className="metric-title">
        <span>Look</span>
        <Palette size={16} color="var(--accent-primary)" />
      </div>
      {!profileInfo ? (
        <div style={{ fontSize: '13px', color: 'var(--text-muted)', marginTop: '10px' }}>Loading...</div>
      ) : (
        <div style={{ display: 'flex', flexDirection: 'column', gap: '10px', marginTop: '10px', fontSize: '13px' }}>
          <fieldset style={{ border: 'none', margin: 0, padding: 0, display: 'flex', gap: '16px', flexWrap: 'wrap' }}>
            <legend className="form-label" style={{ margin: '0 0 4px 0', padding: 0 }}>How MailSocket looks on this computer</legend>
            <label style={{ display: 'flex', alignItems: 'center', gap: '6px', cursor: 'pointer' }}>
              <input type="radio" name="look" checked={theme === 'default'} disabled={busy}
                onChange={() => save({ theme: 'default' }, 'The Default look is on.')} />
              <span>Default</span>
            </label>
            <label style={{ display: 'flex', alignItems: 'center', gap: '6px', cursor: houseId ? 'pointer' : 'not-allowed' }}>
              <input type="radio" name="look" checked={theme === 'hogwarts'} disabled={busy || !houseId}
                onChange={() => houseId && save({ theme: 'hogwarts', house: houseId }, 'The Hogwarts look is on.')} />
              <span>Hogwarts</span>
            </label>
          </fieldset>
          {!houseId && <span style={{ color: 'var(--text-muted)', fontSize: '12px' }}>Pick your house first to use the Hogwarts look.</span>}

          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(220px, 1fr))', gap: '12px' }}>
            <div style={{ display: 'flex', flexDirection: 'column', gap: '4px' }}>
              <label className="form-label" htmlFor="look-house" style={{ margin: 0 }}>Your house</label>
              <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
                {houseId && <HouseEmblem house={houseId} size={26} label="" />}
                <select id="look-house" className="form-input" value={houseId || ''} disabled={busy}
                  onChange={(e) => {
                    const v = e.target.value;
                    // Only the house is sent: the server gives this computer a free character of that house
                    if (isHouseId(v) && v !== houseId) save({ house: v }, `You are now in ${houseName(v)}.`);
                  }}>
                  {!houseId && <option value="">Choose a house</option>}
                  {houses.map(h => <option key={h.id} value={h.id}>{h.name}</option>)}
                </select>
              </div>
            </div>
            <div style={{ display: 'flex', flexDirection: 'column', gap: '4px' }}>
              <label className="form-label" htmlFor="look-character" style={{ margin: 0 }}>Your character</label>
              {houseId && houseCast.length > 0 ? (
                <CharacterSelect id="look-character" cast={houseCast} taken={profileInfo.taken} value={current?.character || ''}
                  mine={current?.character} disabled={busy}
                  onChange={(name) => { if (name !== current?.character) save({ house: houseId, character: name }, `You are now ${name}.`); }} />
              ) : (
                <span style={{ color: 'var(--text-muted)' }}>{houseId ? 'No characters to choose from.' : 'Choose a house first.'}</span>
              )}
            </div>
          </div>
          <span style={{ color: 'var(--text-muted)', fontSize: '12px' }}>Your character's name is what other computers see in the Room and in Chat.</span>
          {note && <span role="status" style={{ color: 'var(--color-success)', fontSize: '12px' }}>{note}</span>}
          {error && <span role="alert" style={{ color: 'var(--color-danger)', fontSize: '12px' }}>{error}</span>}
        </div>
      )}
    </div>
  );
};
