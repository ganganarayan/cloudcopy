import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { AppContext } from '../server.js';

const params = z.object({ id: z.string().uuid() });

/** People who signed up and wait for the super admin. */
export function registerUserRoutes(app: FastifyInstance, ctx: AppContext): void {
  app.register(async (admin) => {
    admin.addHook('preHandler', async (req, reply) => {
      if (req.user.role !== 'super_admin') {
        return reply.status(403).send({ statusCode: 403, error: 'Forbidden', message: 'Only the super admin can do this' });
      }
    });

    admin.get('/users/pending', async () => ({ users: await ctx.auth.pendingUsers() }));

    for (const [action, run] of [
      ['approve', (id: string) => ctx.auth.approve(id)],
      ['decline', (id: string) => ctx.auth.decline(id)],
    ] as const) {
      admin.post(`/users/:id/${action}`, async (req, reply) => {
        const p = params.safeParse(req.params);
        if (!p.success || !(await run(p.data.id))) {
          return reply.status(404).send({ statusCode: 404, error: 'NotFound', message: 'That request is no longer waiting' });
        }
        ctx.log.info('auth', `sign-up ${action}d`, { userId: p.data.id, by: req.user.id });
        return { ok: true };
      });
    }
  });
}
