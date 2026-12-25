import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import type { AppContext } from '../server.js';
import { RESET_MINUTES, SESSION_DAYS } from '../../services/auth.service.js';

const COOKIE = 'cc_session';
const MAX_FAILURES = 10;
const FAILURE_WINDOW_MS = 15 * 60 * 1000;

const loginBody = z.object({ email: z.string().trim().email(), password: z.string().min(1).max(200) });
const signupBody = z.object({
  displayName: z.string().trim().min(1).max(100),
  email: z.string().trim().email(),
  password: z.string().min(12).max(200),
});
const forgotBody = signupBody.pick({ email: true });
const resetBody = signupBody.pick({ email: true, password: true }).extend({ code: z.string().min(1).max(200) });
const setupBody = signupBody.extend({ code: z.string().min(1).max(200) });

function sessionToken(req: FastifyRequest): string | null {
  for (const part of (req.headers.cookie ?? '').split(';')) {
    const [name, value] = part.trim().split('=');
    if (name === COOKIE && value) return value;
  }
  return null;
}

/** Sign-in routes, plus the guard that closes every other /api/v1 route to strangers. */
export function registerAuth(app: FastifyInstance, ctx: AppContext): void {
  const secure = ctx.config.NODE_ENV === 'production' ? '; Secure' : '';
  // Lax, not Strict: Google's redirect back after connecting Drive must carry the cookie.
  const setCookie = (reply: FastifyReply, value: string, maxAgeSec: number) =>
    reply.header('set-cookie', `${COOKIE}=${value}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAgeSec}${secure}`);

  const failures = new Map<string, { count: number; since: number }>();
  const blocked = (ip: string) => {
    const now = Date.now();
    for (const [k, f] of failures) if (now - f.since > FAILURE_WINDOW_MS) failures.delete(k);
    return (failures.get(ip)?.count ?? 0) >= MAX_FAILURES;
  };
  /** Counted before the check runs, so parallel guesses cannot slip past the limit. */
  const countAttempt = (ip: string) => {
    const f = failures.get(ip) ?? { count: 0, since: Date.now() };
    f.count += 1;
    failures.set(ip, f);
  };
  const deny = (reply: FastifyReply, statusCode: number, error: string, message: string) =>
    reply.status(statusCode).send({ statusCode, error, message });
  const tooMany = (reply: FastifyReply) =>
    deny(reply, 429, 'TooManyRequests', 'Too many failed attempts. Try again in 15 minutes.');

  app.addHook('onRequest', async (req, reply) => {
    if (req.routeOptions.config.public) return;
    const token = sessionToken(req);
    const user = token ? await ctx.auth.userForSession(token) : null;
    if (!user) return deny(reply, 401, 'Unauthorized', 'Please sign in');
    req.user = user;
  });

  const open = { config: { public: true } };

  app.get('/auth/state', open, async (req) => {
    const token = sessionToken(req);
    const user = token ? await ctx.auth.userForSession(token) : null;
    return { user, needsSetup: user ? false : await ctx.auth.needsSetup() };
  });

  app.post('/auth/setup', open, async (req, reply) => {
    if (blocked(req.ip)) return tooMany(reply);
    const body = setupBody.safeParse(req.body);
    if (!body.success) {
      return deny(reply, 400, 'BadRequest', 'Enter a name, a valid email and a password of at least 12 characters');
    }
    countAttempt(req.ip);
    if (!ctx.auth.checkSetupCode(body.data.code)) return deny(reply, 403, 'Forbidden', 'That setup code is not right');
    const user = await ctx.auth.createFirstSuperAdmin(body.data);
    if (!user) return deny(reply, 409, 'Conflict', 'A super admin already exists. Please sign in.');
    failures.delete(req.ip);
    setCookie(reply, await ctx.auth.startSession(user.id), SESSION_DAYS * 86_400);
    ctx.log.info('auth', 'super admin created', { userId: user.id });
    return { user };
  });

  app.post('/auth/signup', open, async (req, reply) => {
    if (blocked(req.ip)) return tooMany(reply);
    const body = signupBody.safeParse(req.body);
    if (!body.success) {
      return deny(reply, 400, 'BadRequest', 'Enter a name, a valid email and a password of at least 12 characters');
    }
    countAttempt(req.ip);
    if (await ctx.auth.needsSetup()) return deny(reply, 409, 'Conflict', 'Cloud Copy is not set up yet');
    if (!(await ctx.auth.signUp(body.data))) {
      return deny(reply, 503, 'Unavailable', 'Sign-ups are full right now. Please try again later.');
    }
    ctx.log.info('auth', 'sign-up requested', { ip: req.ip });
    return { ok: true };
  });

  app.post('/auth/login', open, async (req, reply) => {
    if (blocked(req.ip)) return tooMany(reply);
    const body = loginBody.safeParse(req.body);
    if (!body.success) return deny(reply, 400, 'BadRequest', 'Enter your email and password');
    countAttempt(req.ip);
    const user = await ctx.auth.verifyLogin(body.data.email, body.data.password);
    if (!user) {
      ctx.log.warn('auth', 'sign-in failed', { ip: req.ip });
      return deny(reply, 401, 'Unauthorized', 'Wrong email or password');
    }
    if (user === 'pending') return deny(reply, 403, 'Pending', 'Your sign-up is waiting for approval. Please try again later.');
    failures.delete(req.ip);
    setCookie(reply, await ctx.auth.startSession(user.id), SESSION_DAYS * 86_400);
    return { user };
  });

  // By email when Settings has an SMTP login, otherwise in the server log, like the setup code.
  app.post('/auth/forgot', open, async (req, reply) => {
    if (blocked(req.ip)) return tooMany(reply);
    const body = forgotBody.safeParse(req.body);
    if (!body.success) return deny(reply, 400, 'BadRequest', 'Enter a valid email');
    countAttempt(req.ip);
    const code = await ctx.auth.requestReset(body.data.email);
    // Console only: the code must not land in the logs table.
    const toConsole = () => console.log(`Forgot password: one-time code ${code} (works once, for ${RESET_MINUTES} minutes)`);
    const byEmail = await ctx.mail.configured();
    if (code && !byEmail) toConsole();
    if (code && byEmail) {
      // Not waited for: a slower answer would tell a stranger that this email has an account.
      void ctx.mail
        .send({
          to: body.data.email,
          subject: 'Your Cloud Copy code',
          text: `Your one-time code to choose a new Cloud Copy password:\n\n${code}\n\nIt works once, for ${RESET_MINUTES} minutes. If you did not ask for it, ignore this email.`,
        })
        .catch((err: Error) => {
          ctx.log.warn('auth', 'the password reset email could not be sent, the code is in the server log', { err: err.message });
          toConsole();
        });
    }
    ctx.log.info('auth', 'password reset requested', { ip: req.ip });
    return byEmail ? { ok: true, byEmail } : { ok: true }; // the same answer for an unknown email
  });

  app.post('/auth/reset', open, async (req, reply) => {
    if (blocked(req.ip)) return tooMany(reply);
    const body = resetBody.safeParse(req.body);
    if (!body.success) return deny(reply, 400, 'BadRequest', 'Enter the code and a password of 12 to 200 characters');
    countAttempt(req.ip);
    const user = await ctx.auth.resetPassword(body.data);
    if (!user) return deny(reply, 403, 'Forbidden', 'That code is wrong, already used or too old');
    failures.delete(req.ip);
    setCookie(reply, await ctx.auth.startSession(user.id), SESSION_DAYS * 86_400);
    ctx.log.info('auth', 'password reset with a one-time code', { userId: user.id });
    return { user };
  });

  // The old password is not asked for, so a browser that is still signed in is a way back in.
  app.put('/auth/password', async (req, reply) => {
    const body = signupBody.pick({ password: true }).safeParse(req.body);
    if (!body.success) return deny(reply, 400, 'BadRequest', 'Choose a password of 12 to 200 characters');
    await ctx.auth.setPassword(req.user.id, body.data.password, sessionToken(req)!);
    ctx.log.info('auth', 'password changed', { userId: req.user.id });
    return { ok: true };
  });

  app.post('/auth/logout', open, async (req, reply) => {
    const token = sessionToken(req);
    if (token) await ctx.auth.endSession(token);
    setCookie(reply, '', 0);
    return { ok: true };
  });
}

declare module 'fastify' {
  interface FastifyContextConfig {
    /** Reachable without signing in. */
    public?: boolean;
  }
}
