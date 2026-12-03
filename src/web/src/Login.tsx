import { useState, type FormEvent } from 'react';
import { ApiError, api } from './api';
import { Button, Card, Input } from './ui';

export type LoginReason = 'required' | 'expired';

const REASON_TEXT: Record<LoginReason, string> = {
  required: 'Sign in to continue.',
  expired: 'Your session ended. Sign in again.',
};

/**
 * The login surface is public and same-origin. It exchanges the operator token
 * for the HttpOnly session cookie and keeps the token only in this component's
 * state; it is never written to storage or the URL.
 */
export function Login({
  reason,
  onAuthenticated,
}: {
  reason: LoginReason;
  onAuthenticated: () => void;
}) {
  const [token, setToken] = useState('');
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const submit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (pending) return;
    const candidate = token.trim();
    if (candidate === '') {
      setError('Enter the operator token.');
      return;
    }

    setPending(true);
    setError(null);
    try {
      await api.login(candidate);
      onAuthenticated();
    } catch (caught) {
      if (caught instanceof ApiError && caught.status === 401) {
        setError('That token is not valid. Check the token file on the host.');
      } else if (caught instanceof ApiError && caught.status === 429) {
        const seconds = caught.retryAfterSeconds ?? 60;
        setError(`Too many attempts. Try again in ${seconds} seconds.`);
      } else {
        setError('Could not sign in. Check that the brain is running and try again.');
      }
    } finally {
      setPending(false);
    }
  };

  return (
    <div
      data-testid="login-screen"
      className="flex min-h-screen items-center justify-center bg-zinc-950 px-4 text-zinc-200"
    >
      <Card className="w-full max-w-sm p-5">
        <h1 className="text-base font-semibold tracking-tight text-zinc-100">
          Agent Process Segments
        </h1>
        <p className="text-[11px] text-zinc-600">headless agent orchestration</p>
        <p className="mt-4 text-sm text-zinc-400">{REASON_TEXT[reason]}</p>

        <form className="mt-4 space-y-3" aria-label="Sign in" onSubmit={submit}>
          <div className="space-y-1">
            <label htmlFor="operator-token" className="text-xs font-medium text-zinc-300">
              Operator token
            </label>
            <Input
              id="operator-token"
              name="token"
              type="password"
              value={token}
              onChange={(event) => setToken(event.target.value)}
              autoComplete="off"
              autoCapitalize="none"
              autoCorrect="off"
              spellCheck={false}
              maxLength={512}
              autoFocus
              disabled={pending}
              aria-describedby="operator-token-help"
            />
            <p id="operator-token-help" className="text-[11px] leading-snug text-zinc-600">
              Paste the token from the brain&apos;s auth-token file. It is not stored in this
              browser.
            </p>
          </div>

          {error ? (
            <p
              role="alert"
              className="rounded-lg border border-red-900 bg-red-950/50 p-2 text-xs leading-snug text-red-300"
            >
              {error}
            </p>
          ) : null}

          <Button type="submit" variant="primary" className="w-full" disabled={pending}>
            {pending ? 'Signing in…' : 'Sign in'}
          </Button>
        </form>
      </Card>
    </div>
  );
}
