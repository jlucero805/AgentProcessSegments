import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import {
  SESSION_COOKIE_NAME,
  clearSessionCookie,
  parseCookie,
  serializeSessionCookie,
} from '../auth/cookies.js';
import type { AuthService } from '../auth/service.js';

const loginSchema = z.object({
  token: z.string().min(1).max(512),
});

function headerValue(value: string | string[] | undefined): string | undefined {
  return Array.isArray(value) ? value[0] : value;
}

/** Exact method + path exemptions for the default-deny auth guard. */
export function isPublicAuthRoute(method: string, path: string): boolean {
  const verb = method.toUpperCase();
  return (
    (verb === 'POST' && path === '/api/auth/login') ||
    (verb === 'GET' && path === '/api/auth/status') ||
    (verb === 'POST' && path === '/api/auth/logout')
  );
}

export function registerAuthRoutes(app: FastifyInstance, auth: AuthService): void {
  app.post('/api/auth/login', async (request, reply) => {
    reply.header('Cache-Control', 'no-store');
    if (!auth.enabled) return reply.code(204).send();

    let token: string;
    try {
      token = loginSchema.parse(request.body ?? null).token;
    } catch {
      return reply.code(400).send({ error: 'invalid_request' });
    }

    const result = auth.login(token);
    if (result.status === 'too_many_attempts') {
      return reply
        .code(429)
        .header('Retry-After', String(result.retryAfterSeconds))
        .send({ error: 'too_many_attempts' });
    }
    if (result.status === 'invalid_token') {
      return reply.code(401).send({ error: 'invalid_token' });
    }
    if (result.sessionId === null) return reply.code(204).send();
    reply.header(
      'Set-Cookie',
      serializeSessionCookie(result.sessionId, { secure: request.protocol === 'https' }),
    );
    return reply.code(204).send();
  });

  app.get('/api/auth/status', async (request, reply) => {
    reply.header('Cache-Control', 'no-store');
    if (!auth.enabled) return reply.send({ authenticated: true });
    const sessionId = parseCookie(
      headerValue(request.headers.cookie),
      SESSION_COOKIE_NAME,
    );
    const authenticated =
      auth.authenticateSession(sessionId) ||
      auth.authenticateBearer(headerValue(request.headers.authorization));
    return reply.send({ authenticated });
  });

  app.post('/api/auth/logout', async (request, reply) => {
    reply.header('Cache-Control', 'no-store');
    const sessionId = parseCookie(
      headerValue(request.headers.cookie),
      SESSION_COOKIE_NAME,
    );
    if (auth.enabled) auth.logout(sessionId);
    reply.header(
      'Set-Cookie',
      clearSessionCookie({ secure: request.protocol === 'https' }),
    );
    return reply.code(204).send();
  });
}
