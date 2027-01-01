/**
 * First-run "Which house are you in?" dialog. Shown to the owner while this computer has no profile yet.
 * "Later" closes it for this browser session only.
 */
import React, { useState } from 'react';
import { client } from '../api';
import { CastMember, HouseId } from '../types';
import { Modal } from './Modal';
import { useTheme } from '../theme/ThemeContext';
import { HouseEmblem } from '../theme/HouseEmblem';

const LATER_KEY = 'mst_house_dialog_later';

function laterThisSession(): boolean {
  try { return sessionStorage.getItem(LATER_KEY) === '1'; } catch { return false; }
}

/** The first character of the house that nobody in this Room uses yet (else the house default) */
export function suggestCharacter(cast: CastMember[] | undefined, taken: string[]): string {
  if (!cast || cast.length === 0) return '';
  const free = cast.find(c => !taken.includes(c.name));
  return (free || cast[0]).name;
}

/** Select of a house's cast. Names used by someone else in this Room are marked. */
export const CharacterSelect: React.FC<{
  id: string; cast: CastMember[]; taken: string[]; value: string; mine?: string | null; onChange: (name: string) => void; disabled?: boolean;
}> = ({ id, cast, taken, value, mine, onChange, disabled }) => (
  <select id={id} className="form-input" value={value} onChange={(e) => onChange(e.target.value)} disabled={disabled}>
    {cast.map(c => (
      <option key={c.name} value={c.name}>
        {c.name} ({c.role}){taken.includes(c.name) && c.name !== mine ? ' - already used in this Room' : ''}
      </option>
    ))}
  </select>
);

export const HouseFirstRun: React.FC<{ blocked: boolean; onSaved: () => void }> = ({ blocked, onSaved }) => {
  const { profile, profileInfo, houses, reloadProfileInfo } = useTheme();
  const [later, setLater] = useState(laterThisSession);
  const [done, setDone] = useState(false);
  const [house, setHouse] = useState<HouseId | null>(null);
  const [character, setCharacter] = useState('');
  const [useHogwarts, setUseHogwarts] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // Only the owner gets an answer from GET /api/profile, so profileInfo also proves this browser is the owner
  if (blocked || later || done || profile !== null || !profileInfo || profileInfo.profile) return null;

  const cast = house ? profileInfo.cast[house] || [] : [];
  const houseInfo = house ? houses.find(h => h.id === house) : null;

  const pick = (id: HouseId) => {
    setHouse(id);
    setCharacter(suggestCharacter(profileInfo.cast[id], profileInfo.taken));
    setError(null);
  };

  const closeForNow = () => {
    try { sessionStorage.setItem(LATER_KEY, '1'); } catch { /* private mode: closes for this page only */ }
    setLater(true);
  };

  const save = async () => {
    if (!house) return;
    setBusy(true);
    setError(null);
    try {
      await client.setProfile({ house, ...(character ? { character } : {}), theme: useHogwarts ? 'hogwarts' : 'default' });
      setDone(true);
      await reloadProfileInfo();
      onSaved();
    } catch (err: any) {
      setError(err?.message || 'Could not save your house. Try again.');
    } finally {
      setBusy(false);
    }
  };

  return (
    <Modal title="Which house are you in?" maxWidth="560px" onClose={closeForNow} dismissOnBackdrop={false}>
      <div className="modal-body" style={{ display: 'flex', flexDirection: 'column', gap: '14px', fontSize: '13px' }}>
        <div className="house-grid" role="group" aria-label="Houses">
          {houses.map(h => (
            <button key={h.id} type="button" className="house-card" aria-pressed={house === h.id} onClick={() => pick(h.id)} disabled={busy}>
              <HouseEmblem house={h.id} size={40} label="" />
              <span>
                <strong>{h.name}</strong>
                <small>{h.traits}</small>
              </span>
            </button>
          ))}
        </div>

        {houseInfo && (
          <div style={{ display: 'flex', flexDirection: 'column', gap: '8px' }}>
            <div role="status" style={{ fontSize: '14px' }}>
              {character ? <>You are <strong>{character}</strong> of {houseInfo.name}.</> : <>You are in {houseInfo.name}.</>}
            </div>
            {cast.length > 0 && (
              <>
                <label className="form-label" htmlFor="first-run-character" style={{ margin: 0 }}>Change character</label>
                <CharacterSelect id="first-run-character" cast={cast} taken={profileInfo.taken} value={character} onChange={setCharacter} disabled={busy} />
              </>
            )}
            <label style={{ display: 'flex', alignItems: 'center', gap: '8px', cursor: 'pointer' }}>
              <input type="checkbox" checked={useHogwarts} onChange={(e) => setUseHogwarts(e.target.checked)} disabled={busy} />
              <span>Use the Hogwarts look</span>
            </label>
            <span style={{ color: 'var(--text-muted)', fontSize: '12px' }}>
              You can change this later in Settings &gt; MailSocket on this computer &gt; Look.
            </span>
          </div>
        )}

        {error && <div role="alert" style={{ color: 'var(--color-danger)' }}>{error}</div>}
      </div>
      <div className="modal-footer">
        <button type="button" className="btn btn-secondary btn-sm" onClick={closeForNow} disabled={busy}>Later</button>
        <button type="button" className="btn btn-primary btn-sm" onClick={save} disabled={busy || !house}>{busy ? 'Saving...' : 'Done'}</button>
      </div>
    </Modal>
  );
};
