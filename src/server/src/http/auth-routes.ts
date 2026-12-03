import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import {
  parseSessionCookie,
  serializeClearedSessionCookie,
  serializeSessionCookie,
} from '../auth/cookies.js';
import type { AuthService } from '../auth/service.js';

const loginSchema = z.object({
  token: z.string().min(1).max(512),
});

function headerValue(value: string | string[] | undefined): string | undefined {
  return Array.isArray(value) ? value[0] : value;
}

/**
 * The three public auth routes. The auth guard exempts them by exact method +
 * path, but the Host and same-origin checks still apply to every request.
 */
export function registerAuthRoutes(app: FastifyInstance, auth: AuthService): void {
  app.post('/api/auth/login', async (request, reply) => {
    reply.header('Cache-Control', 'no-store');
    if (!auth.enabled) return reply.code(204).send();

    const parsed = loginSchema.safeParse(request.body);
    if (!parsed.success) {
      return reply.code(400).send({ error: 'invalid_request' });
    }

    const result = auth.login(parsed.data.token);
    if (result.status === 'invalid') {
      return reply.code(401).send({ error: 'invalid_token' });
    }
    if (result.status === 'throttled') {
      return reply
        .header('Retry-After', String(result.retryAfterSeconds))
        .code(429)
        .send({ error: 'too_many_attempts' });
    }
    if (result.sessionId !== null) {
      reply.header(
        'Set-Cookie',
        serializeSessionCookie(result.sessionId, request.protocol === 'https'),
      );
    }
    return reply.code(204).send();
  });

  app.get('/api/auth/status', async (request, reply) => {
    reply.header('Cache-Control', 'no-store');
    if (!auth.enabled) return reply.send({ authenticated: true });
    return reply.send({
      authenticated: auth.authenticateApi(
        headerValue(request.headers.cookie),
        headerValue(request.headers.authorization),
      ),
    });
  });

  app.post('/api/auth/logout', async (request, reply) => {
    reply.header('Cache-Control', 'no-store');
    if (!auth.enabled) return reply.code(204).send();

    const rawId = parseSessionCookie(headerValue(request.headers.cookie));
    auth.logout(rawId);
    reply.header('Set-Cookie', serializeClearedSessionCookie(request.protocol === 'https'));
    return reply.code(204).send();
  });
}
