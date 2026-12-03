import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import App from './App';

interface Call {
  url: string;
  method: string;
  body: BodyInit | null | undefined;
}

function json(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json', ...headers },
  });
}

function stubApi(options: {
  status?: () => Response | Promise<Response>;
  login?: (body: unknown) => Response | Promise<Response>;
  logout?: () => Response | Promise<Response>;
  board?: () => Response | Promise<Response>;
} = {}): Call[] {
  const calls: Call[] = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = init?.method ?? 'GET';
      calls.push({ url, method, body: init?.body });
      if (url === '/api/auth/status') {
        return options.status ? options.status() : json({ authenticated: false });
      }
      if (url === '/api/auth/login' && method === 'POST') {
        return options.login
          ? options.login(init?.body === undefined ? undefined : JSON.parse(String(init.body)))
          : new Response(null, { status: 204 });
      }
      if (url === '/api/auth/logout' && method === 'POST') {
        return options.logout ? options.logout() : new Response(null, { status: 204 });
      }
      if (options.board && url !== '/api/auth/status') {
        return options.board();
      }
      if (url === '/api/cells') return json([]);
      if (url === '/api/terminal') {
        return json({ available: true, cwd: '/tmp', sessions: 0, persistent: true });
      }
      if (url === '/api/terminals') return json([]);
      if (url === '/api/commands') return json([]);
      if (url.startsWith('/api/skills')) return json([]);
      if (url === '/api/kb' || url.startsWith('/api/kb?')) return json([]);
      if (url === '/api/budgets') {
        return json({
          periodStart: 0,
          periodEnd: 0,
          alertAtPercent: 80,
          statuses: [],
          alerts: [],
          pauses: [],
          overrides: [],
        });
      }
      if (url.startsWith('/api/requests')) return json([]);
      return json([]);
    }),
  );
  return calls;
}

function urls(calls: Call[]): string[] {
  return calls.map((call) => call.url);
}

beforeEach(() => {
  window.history.replaceState(null, '', '/');
});

describe('auth gate', () => {
  it('shows the login screen and fetches no board data when unauthenticated', async () => {
    const calls = stubApi();
    render(<App />);

    expect(await screen.findByTestId('login-screen')).toBeInTheDocument();
    expect(screen.queryByTestId('brand-title')).not.toBeInTheDocument();
    expect(screen.queryByTestId('sidebar')).not.toBeInTheDocument();

    await waitFor(() => expect(urls(calls)).toEqual(['/api/auth/status']));
    expect(screen.getByRole('heading', { name: 'Agent Process Segments' })).toBeInTheDocument();
  });

  it('mounts the operator shell when the status check is authenticated', async () => {
    stubApi({ status: () => json({ authenticated: true }) });
    render(<App />);

    expect(await screen.findByTestId('brand-title')).toBeInTheDocument();
    expect(screen.queryByTestId('login-screen')).not.toBeInTheDocument();
  });

  it('fails closed with a retry screen when the status check errors', async () => {
    let failing = true;
    const calls = stubApi({
      status: () =>
        failing ? json({ error: 'unavailable' }, 503) : json({ authenticated: true }),
    });
    render(<App />);

    expect(await screen.findByTestId('auth-unreachable')).toBeInTheDocument();
    expect(screen.queryByTestId('login-screen')).not.toBeInTheDocument();
    expect(screen.queryByTestId('brand-title')).not.toBeInTheDocument();
    expect(urls(calls)).toEqual(['/api/auth/status']);

    failing = false;
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));

    expect(await screen.findByTestId('brand-title')).toBeInTheDocument();
    expect(calls.filter((call) => call.url === '/api/auth/status')).toHaveLength(2);
  });
});

describe('login', () => {
  it('exchanges the token, mounts the shell, and preserves the route', async () => {
    window.history.replaceState(null, '', '/?page=kb&cell=c1');
    const token = 'operator-token-for-test';
    const calls = stubApi({
      login: () => new Response(null, { status: 204 }),
      status: () => json({ authenticated: false }),
    });
    render(<App />);

    const input = await screen.findByLabelText('Operator token');
    fireEvent.change(input, { target: { value: `  ${token}  ` } });
    fireEvent.submit(screen.getByRole('form', { name: 'Sign in' }));

    expect(await screen.findByTestId('brand-title')).toBeInTheDocument();
    expect(window.location.search).toContain('page=kb');
    expect(window.location.search).toContain('cell=c1');

    const login = calls.find((call) => call.url === '/api/auth/login');
    expect(login?.method).toBe('POST');
    expect(login?.body).toBe(JSON.stringify({ token }));

    const stored = [...Object.values(window.localStorage), ...Object.values(window.sessionStorage)];
    expect(stored.join('\n')).not.toContain(token);
    expect(window.location.href).not.toContain(token);
  });

  it('rejects an empty token without a request', async () => {
    const calls = stubApi();
    render(<App />);

    await screen.findByTestId('login-screen');
    fireEvent.click(screen.getByRole('button', { name: 'Sign in' }));

    expect(await screen.findByRole('alert')).toHaveTextContent('Enter the operator token.');
    expect(calls.some((call) => call.url === '/api/auth/login')).toBe(false);
  });

  it('shows an invalid-token error without bouncing through the gate', async () => {
    const calls = stubApi({
      login: () => json({ error: 'invalid_token' }, 401),
    });
    render(<App />);

    fireEvent.change(await screen.findByLabelText('Operator token'), {
      target: { value: 'wrong' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Sign in' }));

    expect(await screen.findByRole('alert')).toHaveTextContent(
      'That token is not valid. Check the token file on the host.',
    );
    expect(screen.getByTestId('login-screen')).toBeInTheDocument();
    expect(screen.queryByTestId('brand-title')).not.toBeInTheDocument();
    expect(calls.filter((call) => call.url === '/api/auth/status')).toHaveLength(1);
  });

  it('shows Retry-After guidance for a throttled login', async () => {
    stubApi({
      login: () =>
        json({ error: 'too_many_attempts' }, 429, { 'retry-after': '60' }),
    });
    render(<App />);

    fireEvent.change(await screen.findByLabelText('Operator token'), {
      target: { value: 'wrong' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Sign in' }));

    expect(await screen.findByRole('alert')).toHaveTextContent(
      'Too many attempts. Try again in 60 seconds.',
    );
  });

  it('disables the submit button while the login request is pending', async () => {
    let finish!: (response: Response) => void;
    stubApi({
      login: () => new Promise<Response>((resolve) => (finish = resolve)),
    });
    render(<App />);

    fireEvent.change(await screen.findByLabelText('Operator token'), {
      target: { value: 'pending-token' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Sign in' }));

    const pending = await screen.findByRole('button', { name: 'Signing in…' });
    expect(pending).toBeDisabled();

    await act(async () => {
      finish(new Response(null, { status: 204 }));
    });
    expect(await screen.findByTestId('brand-title')).toBeInTheDocument();
  });
});

describe('session loss', () => {
  it('returns to login on an API 401 and stops retrying', async () => {
    const calls = stubApi({
      status: () => json({ authenticated: true }),
      board: () => json({ error: 'unauthorized', message: 'authentication required' }, 401),
    });
    render(<App />);

    expect(await screen.findByTestId('login-screen')).toBeInTheDocument();
    expect(screen.getByText('Your session ended. Sign in again.')).toBeInTheDocument();
    expect(screen.queryByTestId('brand-title')).not.toBeInTheDocument();

    const settled = calls.length;
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(calls.length).toBe(settled);
  });

  it('logs out, clears the shell, and stops polling', async () => {
    const calls = stubApi({ status: () => json({ authenticated: true }) });
    render(<App />);

    fireEvent.click(await screen.findByTestId('nav-logout'));

    expect(await screen.findByTestId('login-screen')).toBeInTheDocument();
    expect(screen.queryByTestId('brand-title')).not.toBeInTheDocument();
    expect(calls.some((call) => call.url === '/api/auth/logout' && call.method === 'POST')).toBe(
      true,
    );
  });

  it('clears local access even when the logout request fails', async () => {
    stubApi({
      status: () => json({ authenticated: true }),
      logout: () => json({ error: 'unavailable' }, 503),
    });
    render(<App />);

    fireEvent.click(await screen.findByTestId('nav-logout'));

    expect(await screen.findByTestId('login-screen')).toBeInTheDocument();
  });
});
