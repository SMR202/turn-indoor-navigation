import { useState } from 'react';
import { api, ApiError, useApi } from '../api';
import { href } from '../router';
import { isStaff, useSession } from '../session';
import { Field, fmt, Icon, Modal, useToast } from '../ui';

type Member = {
  id: string;
  email: string;
  name: string;
  role: 'owner' | 'editor' | 'staff';
  created_at: string;
};

/** People in an organisation. Owners add editors and owners; editors can see the list. */
export function TeamPage() {
  const { user, orgs } = useSession();
  const staff = isStaff(user);
  const [orgId, setOrgId] = useState(user.org_id ?? orgs[0]?.id ?? '');
  const members = useApi<Member[]>(orgId ? `/orgs/${orgId}/users` : null);
  const toast = useToast();
  const [adding, setAdding] = useState(false);
  const [link, setLink] = useState<{ name: string; url: string } | null>(null);
  const canManage = staff || user.role === 'owner';
  const showLink = (name: string, token: string) =>
    setLink({
      name,
      url: `${location.origin}${location.pathname}${href.invite(token)}`,
    });
  const sendLink = async (m: Member) => {
    try {
      const r = await api<{ invite: string }>(
        `/orgs/${orgId}/users/${m.id}/invite`,
        { body: {} },
      );
      showLink(m.name, r.invite);
    } catch (e) {
      toast(e instanceof ApiError ? e.message : 'Could not make a link');
    }
  };
  const remove = async (m: Member) => {
    if (
      !window.confirm(`Remove ${m.name} (${m.email}) from this organisation?`)
    )
      return;
    try {
      await api(`/orgs/${orgId}/users/${m.id}`, { method: 'DELETE' });
      toast(`${m.name} removed`);
      members.reload();
    } catch (e) {
      toast(e instanceof ApiError ? e.message : 'Could not remove');
    }
  };
  return (
    <div className="page">
      <div className="page-head">
        <div>
          <h1>Team</h1>
          <p className="muted">
            Owners publish and manage people; editors prepare maps, places and
            beacons.
          </p>
        </div>
        <div className="row">
          {staff && (
            <select
              className="select"
              aria-label="Organisation"
              style={{ width: 240 }}
              value={orgId}
              onChange={(e) => setOrgId(e.target.value)}
            >
              {orgs.map((o) => (
                <option key={o.id} value={o.id}>
                  {o.name}
                </option>
              ))}
            </select>
          )}
          {canManage && (
            <button className="btn primary" onClick={() => setAdding(true)}>
              <Icon name="plus" size={16} /> Add person
            </button>
          )}
        </div>
      </div>
      <div className="card flush">
        <table className="table">
          <thead>
            <tr>
              <th>Name</th>
              <th>Email</th>
              <th>Role</th>
              <th>Since</th>
              <th>
                <span className="sr-only">Actions</span>
              </th>
            </tr>
          </thead>
          <tbody>
            {(members.data ?? []).map((m) => (
              <tr key={m.id}>
                <td>
                  <div className="row">
                    <div
                      className="avatar"
                      style={{ width: 28, height: 28, fontSize: 11 }}
                    >
                      {m.name
                        .split(' ')
                        .map((p) => p[0])
                        .slice(0, 2)
                        .join('')}
                    </div>
                    <b>{m.name}</b>
                    {m.id === user.id && <span className="badge">You</span>}
                  </div>
                </td>
                <td className="muted">{m.email}</td>
                <td>
                  <span
                    className={`badge ${m.role === 'owner' ? 'accent' : ''}`}
                  >
                    {m.role}
                  </span>
                </td>
                <td className="muted">{fmt.date(m.created_at)}</td>
                <td style={{ textAlign: 'right' }}>
                  {canManage && m.id !== user.id && (
                    <>
                      <button
                        className="btn ghost sm"
                        onClick={() => void sendLink(m)}
                      >
                        New password link
                      </button>
                      <button
                        className="btn ghost sm danger"
                        onClick={() => void remove(m)}
                      >
                        Remove
                      </button>
                    </>
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
        {members.data && members.data.length === 0 && (
          <div className="empty">Nobody here yet.</div>
        )}
      </div>
      {adding && (
        <AddPerson
          orgId={orgId}
          onClose={() => setAdding(false)}
          onAdded={(name, invite) => {
            setAdding(false);
            showLink(name, invite);
            members.reload();
          }}
        />
      )}
      {link && <LinkModal {...link} onClose={() => setLink(null)} />}
    </div>
  );
}

function LinkModal({
  name,
  url,
  onClose,
}: {
  name: string;
  url: string;
  onClose: () => void;
}) {
  const toast = useToast();
  return (
    <Modal
      title={`Link for ${name}`}
      onClose={onClose}
      footer={
        <button
          className="btn primary"
          onClick={() =>
            void navigator.clipboard
              .writeText(url)
              .then(() => toast('Link copied'))
              .catch(() => toast('Select the link and copy it'))
          }
        >
          Copy link
        </button>
      }
    >
      <p className="muted">
        Send this to {name} yourself: TURN does not send emails. It lets them
        choose a password, works once and ends after 7 days.
      </p>
      <input
        className="input mono"
        readOnly
        aria-label="Invitation link"
        value={url}
        onFocus={(e) => e.target.select()}
      />
    </Modal>
  );
}

function AddPerson({
  orgId,
  onClose,
  onAdded,
}: {
  orgId: string;
  onClose: () => void;
  onAdded: (name: string, invite: string) => void;
}) {
  const [email, setEmail] = useState('');
  const [name, setName] = useState('');
  const [role, setRole] = useState<'editor' | 'owner'>('editor');
  const [error, setError] = useState<string | null>(null);
  const add = async () => {
    try {
      const r = await api<{ invite: string }>(`/orgs/${orgId}/users`, {
        body: { email, name, role },
      });
      onAdded(name, r.invite);
    } catch (e) {
      setError(e instanceof ApiError ? e.message : 'Could not add');
    }
  };
  return (
    <Modal
      title="Add a person"
      onClose={onClose}
      footer={
        <>
          <button className="btn" onClick={onClose}>
            Cancel
          </button>
          <button
            className="btn primary"
            disabled={!email.includes('@') || !name.trim()}
            onClick={() => void add()}
          >
            Add
          </button>
        </>
      }
    >
      <Field label="Name">
        <input
          className="input"
          autoFocus
          value={name}
          onChange={(e) => setName(e.target.value)}
        />
      </Field>
      <Field label="Work email">
        <input
          className="input"
          type="email"
          value={email}
          onChange={(e) => setEmail(e.target.value)}
        />
      </Field>
      <Field label="Role">
        <div className="segmented">
          <button
            className={role === 'editor' ? 'on' : ''}
            aria-pressed={role === 'editor'}
            onClick={() => setRole('editor')}
          >
            Editor: prepares changes
          </button>
          <button
            className={role === 'owner' ? 'on' : ''}
            aria-pressed={role === 'owner'}
            onClick={() => setRole('owner')}
          >
            Owner: publishes and manages people
          </button>
        </div>
      </Field>
      {error && <div className="banner">{error}</div>}
    </Modal>
  );
}
