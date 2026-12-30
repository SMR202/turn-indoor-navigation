import { useState, type ReactNode } from 'react';
import { api, ApiError, serverInfo } from '../api';
import { Icon, Mark } from '../ui';

const accounts = [
  {
    email: 'owner@harbour.demo',
    name: 'Amira Khan',
    role: 'Venue owner · Harbour Group (demo)',
  },
  {
    email: 'editor@harbour.demo',
    name: 'Leo Park',
    role: 'Editor · Harbour Group (demo)',
  },
  {
    email: 'home@turn.local',
    name: 'Home owner',
    role: 'Owner · private home venue (if loaded)',
  },
  {
    email: 'ops@turn.local',
    name: 'TURN Operations',
    role: 'TURN staff · all organisations',
  },
];

/** The dark brand half and the form half shared by both sign-in pages. */
function Page({ children }: { children: ReactNode }) {
  return (
    <div className="signin">
      <section className="brand-panel">
        <div className="grid-bg" />
        <div className="row" style={{ position: 'relative', gap: 12 }}>
          <Mark size={34} tile="#1C2433" />
          <b style={{ letterSpacing: '0.24em' }}>TURN</b>
        </div>
        <div style={{ marginTop: 'auto', position: 'relative', maxWidth: 520 }}>
          <svg
            width="160"
            height="160"
            viewBox="0 0 64 64"
            className="draw"
            style={{ marginBottom: 28 }}
          >
            <path
              d="M22 47 V31 Q22 23 30 23 H43"
              fill="none"
              stroke="#F2F1EE"
              strokeWidth="4"
              strokeLinecap="round"
              strokeLinejoin="round"
            />
            <path
              d="M37 16 L44 23 L37 30"
              fill="none"
              stroke="#F2F1EE"
              strokeWidth="4"
              strokeLinecap="round"
              strokeLinejoin="round"
            />
            <circle
              cx="22"
              cy="47"
              r="4.6"
              fill="#4064F0"
              stroke="#F2F1EE"
              strokeWidth="2"
            />
          </svg>
          <h1
            style={{ fontSize: 40, lineHeight: 1.1, letterSpacing: '-0.03em' }}
          >
            Indoor navigation, managed.
          </h1>
          <p
            style={{
              color: '#B9BFCA',
              fontSize: 16,
              marginTop: 14,
              lineHeight: 1.55,
            }}
          >
            Import floor plans, describe every place, plan beacons and publish a
            venue visitors can navigate — then see how they use it.
          </p>
          <div
            className="col"
            style={{ marginTop: 28, gap: 12, color: '#B9BFCA' }}
          >
            {[
              [
                'layers',
                'Floor plans in, routable maps out — validated before they go live',
              ],
              [
                'beacon',
                'Beacon layouts simulated for coverage before anything is mounted',
              ],
              [
                'walk',
                'Anonymous visitor analytics: searches, routes and arrivals',
              ],
            ].map(([icon, text]) => (
              <div className="row" key={text} style={{ gap: 12 }}>
                <span
                  style={{
                    width: 30,
                    height: 30,
                    borderRadius: 9,
                    background: '#1C2433',
                    display: 'grid',
                    placeItems: 'center',
                  }}
                >
                  <Icon name={icon!} size={16} color="#F2F1EE" />
                </span>
                {text}
              </div>
            ))}
          </div>
        </div>
        <p
          style={{
            position: 'relative',
            color: '#7A8394',
            marginTop: 40,
            fontSize: 12.5,
          }}
        >
          TURN Studio for venues · TURN Ops for the TURN team
        </p>
      </section>
      <section className="form">
        <div>{children}</div>
      </section>
    </div>
  );
}

function Failure({ text }: { text: string }) {
  return (
    <div
      className="banner"
      role="alert"
      style={{
        margin: 0,
        background: 'var(--c-danger-soft)',
        color: 'var(--c-danger)',
      }}
    >
      {text}
    </div>
  );
}

/** Runs one sign-in request and keeps its busy and error state. */
function useSignIn(onSignedIn: (token: string) => void) {
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const submit = async (path: string, body: unknown) => {
    setBusy(true);
    setError(null);
    try {
      const r = await api<{ token: string }>(path, { body });
      onSignedIn(r.token);
    } catch (e) {
      setError(e instanceof ApiError ? e.message : 'Sign-in failed');
    } finally {
      setBusy(false);
    }
  };
  return { error, setError, busy, submit };
}

export function SignIn({
  onSignedIn,
}: {
  onSignedIn: (token: string) => void;
}) {
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const { error, busy, submit } = useSignIn(onSignedIn);
  return (
    <Page>
      <h1>Sign in</h1>
      <p className="muted" style={{ marginTop: 6 }}>
        Use the email address you were invited with.
      </p>
      <form
        className="col"
        style={{ marginTop: 24, gap: 12 }}
        onSubmit={(e) => {
          e.preventDefault();
          void submit('/auth/login', { email: email.trim(), password });
        }}
      >
        <div className="field">
          <label htmlFor="email">Email</label>
          <input
            id="email"
            className="input"
            type="email"
            autoComplete="username"
            value={email}
            onChange={(e) => setEmail(e.target.value)}
          />
        </div>
        <div className="field">
          <label htmlFor="password">Password</label>
          <input
            id="password"
            className="input"
            type="password"
            autoComplete="current-password"
            value={password}
            onChange={(e) => setPassword(e.target.value)}
          />
        </div>
        <button
          className="btn primary lg"
          disabled={busy || !email.includes('@') || !password}
        >
          Sign in
        </button>
        {error && <Failure text={error} />}
      </form>
      <p className="subtle" style={{ marginTop: 16, fontSize: 12.5 }}>
        Forgot your password? An owner of your organisation can send you a new
        link from the Team page.
      </p>
      {serverInfo.devAuth && (
        <>
          <div className="eyebrow" style={{ margin: '28px 0 10px' }}>
            Demo accounts on this development server
          </div>
          <div className="col" style={{ gap: 8 }}>
            {accounts.map((a) => (
              <button
                key={a.email}
                className="account"
                onClick={() =>
                  void submit('/auth/dev-login', { email: a.email })
                }
                disabled={busy}
              >
                <div className="avatar">
                  {a.name
                    .split(' ')
                    .map((p) => p[0])
                    .join('')
                    .slice(0, 2)}
                </div>
                <div className="grow">
                  <div style={{ fontWeight: 600 }}>{a.name}</div>
                  <div className="subtle" style={{ fontSize: 12.5 }}>
                    {a.role}
                  </div>
                </div>
                <Icon name="forward" size={16} color="var(--c-text-subtle)" />
              </button>
            ))}
          </div>
        </>
      )}
    </Page>
  );
}

const MIN_PASSWORD = 12;

/** Opened from an invitation or reset link. */
export function ChoosePassword({
  token,
  onSignedIn,
}: {
  token: string;
  onSignedIn: (token: string) => void;
}) {
  const [password, setPassword] = useState('');
  const [again, setAgain] = useState('');
  const { error, setError, busy, submit } = useSignIn(onSignedIn);
  return (
    <Page>
      <h1>Choose your password</h1>
      <p className="muted" style={{ marginTop: 6 }}>
        At least {MIN_PASSWORD} characters. A few unrelated words are easy to
        remember and hard to guess.
      </p>
      <form
        className="col"
        style={{ marginTop: 24, gap: 12 }}
        onSubmit={(e) => {
          e.preventDefault();
          if (password !== again) setError('The two passwords are different.');
          else void submit('/auth/set-password', { token, password });
        }}
      >
        <div className="field">
          <label htmlFor="new-password">New password</label>
          <input
            id="new-password"
            className="input"
            type="password"
            autoComplete="new-password"
            value={password}
            onChange={(e) => setPassword(e.target.value)}
          />
        </div>
        <div className="field">
          <label htmlFor="again">Type it again</label>
          <input
            id="again"
            className="input"
            type="password"
            autoComplete="new-password"
            value={again}
            onChange={(e) => setAgain(e.target.value)}
          />
        </div>
        <button
          className="btn primary lg"
          disabled={busy || password.length < MIN_PASSWORD || !again}
        >
          Save and sign in
        </button>
        {error && <Failure text={error} />}
      </form>
    </Page>
  );
}
