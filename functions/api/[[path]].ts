import workerHandler from '../../worker/src/index';
import type { Env } from '../../worker/src/types';

export const onRequest: PagesFunction<Env> = async ({ request, env }) => {
  if (!env.DB) {
    return new Response(JSON.stringify({ error: 'Serviço indisponível.' }), {
      status: 503,
      headers: { 'Content-Type': 'application/json; charset=utf-8' },
    });
  }
  return workerHandler.fetch(request, env);
};
