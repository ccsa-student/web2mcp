import { Router } from 'express';
import { requestMessage } from '../../shared/requests.js';
import { asyncHandler } from '../routes/apiRouter.js';
import { RequestError, type RequestDesk } from './requestDesk.js';

export function createRequestRouter(requests: RequestDesk): Router {
  const router = Router();

  router.get('/', asyncHandler(async (_req, res) => {
    res.json({ requests: await requests.list() });
  }));

  router.delete('/', asyncHandler(async (_req, res) => {
    await requests.clearFinished();
    res.status(204).end();
  }));

  router.get('/:id', asyncHandler(async ({ params: { id } }, res) => {
    const request = await requests.get(id);
    if (!request) throw new RequestError(404, `Request ${id} not found`);
    res.json({ request, message: requestMessage(request) });
  }));

  for (const answer of ['send', 'decline'] as const) {
    router.post(`/:id/${answer}`, asyncHandler(async (req, res) => {
      const request = await requests.answer(req.params.id, answer, 'studio');
      res.status(202).json({ request, message: requestMessage(request) });
    }));
  }

  return router;
}
