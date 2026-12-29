import type { Request, Response } from 'express';
import type { StudioEvent } from '../../shared/types.js';

export interface StudioEventBus {
  emit(event: StudioEvent): void;
  attachSseHandler(req: Request, res: Response): void;
  getClientCount(): number;
  closeAll(): void;
}

export interface StudioEventBusOptions {
  heartbeatMs?: number;
}

export function createStudioEventBus(options: StudioEventBusOptions = {}): StudioEventBus {
  const heartbeatMs = Math.max(1000, options.heartbeatMs ?? 25000);
  const clients = new Set<Response>();
  let heartbeatTimer: NodeJS.Timeout | undefined;

  function stopHeartbeatIfIdle(): void {
    if (clients.size === 0 && heartbeatTimer) {
      clearInterval(heartbeatTimer);
      heartbeatTimer = undefined;
    }
  }

  function removeClient(res: Response): void {
    if (clients.delete(res)) {
      stopHeartbeatIfIdle();
    }
  }

  function safeWrite(res: Response, chunk: string): boolean {
    if (res.writableEnded || res.destroyed) {
      removeClient(res);
      return false;
    }
    try {
      res.write(chunk);
      return true;
    } catch {
      removeClient(res);
      return false;
    }
  }

  function ensureHeartbeat(): void {
    if (heartbeatTimer) return;
    heartbeatTimer = setInterval(() => {
      for (const client of Array.from(clients)) {
        safeWrite(client, ': heartbeat\n\n');
      }
    }, heartbeatMs);
    heartbeatTimer.unref?.();
  }

  return {
    emit(event: StudioEvent): void {
      if (clients.size === 0) return;
      const frame = `id: ${event.id}\ndata: ${JSON.stringify(event)}\n\n`;
      for (const client of Array.from(clients)) {
        safeWrite(client, frame);
      }
    },

    attachSseHandler(req: Request, res: Response): void {
      res.status(200);
      res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
      res.setHeader('Cache-Control', 'no-cache, no-transform');
      res.setHeader('Connection', 'keep-alive');
      res.setHeader('X-Accel-Buffering', 'no');
      res.flushHeaders?.();

      clients.add(res);
      ensureHeartbeat();

      let closed = false;
      const cleanup = () => {
        if (closed) return;
        closed = true;
        removeClient(res);
      };

      req.on('close', cleanup);
      res.on('close', cleanup);
      res.on('error', cleanup);

      safeWrite(res, ': connected\n\n');
    },

    getClientCount(): number {
      return clients.size;
    },

    closeAll(): void {
      if (heartbeatTimer) {
        clearInterval(heartbeatTimer);
        heartbeatTimer = undefined;
      }
      for (const client of Array.from(clients)) {
        try {
          if (!client.writableEnded && !client.destroyed) {
            client.end();
          }
        } catch {
          void 0;
        }
      }
      clients.clear();
    },
  };
}
