import { useState } from 'react';
import { api, ApiError, useApi } from '../api';
import { fmt, Icon, useToast } from '../ui';

/** Gives a phone the right to place and calibrate this venue's beacons on site. */
export function SetupPhones({ venueId }: { venueId: string }) {
  const toast = useToast();
  const access = useApi<{ phones: number }>(`/venues/${venueId}/setup-access`);
  const [made, setMade] = useState<{ code: string; expiresAt: string } | null>(
    null,
  );
  const phones = access.data?.phones ?? 0;
  const attempt = async (work: () => Promise<void>) => {
    try {
      await work();
      access.reload();
    } catch (e) {
      toast(e instanceof ApiError ? e.message : 'That did not work');
    }
  };
  const make = () =>
    attempt(async () =>
      setMade(await api(`/venues/${venueId}/setup-codes`, { body: {} })),
    );
  const revoke = () =>
    attempt(async () => {
      if (
        !window.confirm(
          'Stop all phones from changing the beacons of this venue? Beacons already placed stay.',
        )
      )
        return;
      await api(`/venues/${venueId}/setup-access`, { method: 'DELETE' });
      setMade(null);
    });
  return (
    <div className="card">
      <h2>Set up on site</h2>
      <p className="subtle" style={{ marginTop: 4 }}>
        Place and calibrate beacons with a phone in the building. In the TURN
        app: Settings, Venue setup tools, then type the code.
      </p>
      {made ? (
        <div style={{ marginTop: 14 }}>
          <div
            className="mono"
            style={{ fontSize: 28, fontWeight: 700, letterSpacing: '0.08em' }}
          >
            {made.code.slice(0, 4)} {made.code.slice(4)}
          </div>
          <div className="subtle" style={{ fontSize: 12.5 }}>
            For one phone, until {fmt.time(made.expiresAt)}
          </div>
        </div>
      ) : null}
      <div className="row" style={{ marginTop: 14 }}>
        <button className="btn" onClick={() => void make()}>
          <Icon name="plus" size={16} />{' '}
          {made ? 'Another code' : 'Get a setup code'}
        </button>
        {phones > 0 && (
          <button className="btn ghost sm danger" onClick={() => void revoke()}>
            Remove access of {phones} {phones === 1 ? 'phone' : 'phones'}
          </button>
        )}
      </div>
    </div>
  );
}
