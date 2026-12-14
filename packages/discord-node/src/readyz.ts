import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';

export type ReadinessCheck = () => boolean | Promise<boolean>;

export interface ReadyzServer {
  readonly port: number;
  close(): Promise<void>;
}

const CHECK_TIMEOUT_MS = 2_000;

/**
 * Serves GET /readyz on localhost only. 200 when every check passes (for the bot: Gateway READY and the
 * database answers), 503 otherwise. Deploy scripts use this, not "the process is running", as healthy.
 */
export async function startReadyz(opts: {
  port: number;
  host?: string;
  checks: Readonly<Record<string, ReadinessCheck>>;
}): Promise<ReadyzServer> {
  const server: Server = createServer((req, res) => {
    if (req.method !== 'GET' || req.url !== '/readyz') {
      res.writeHead(404).end();
      return;
    }
    void runChecks(opts.checks).then((results) => {
      const ok = Object.values(results).every(Boolean);
      res.writeHead(ok ? 200 : 503, { 'content-type': 'application/json' }).end(JSON.stringify({ ok, checks: results }));
    });
  });

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(opts.port, opts.host ?? '127.0.0.1', resolve);
  });

  return {
    port: (server.address() as AddressInfo).port,
    close: () => new Promise((resolve, reject) => server.close((err) => (err ? reject(err) : resolve()))),
  };
}

async function runChecks(checks: Readonly<Record<string, ReadinessCheck>>): Promise<Record<string, boolean>> {
  const entries = await Promise.all(
    Object.entries(checks).map(async ([name, check]) => [name, await withTimeout(check)] as const),
  );
  return Object.fromEntries(entries);
}

async function withTimeout(check: ReadinessCheck): Promise<boolean> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<boolean>((resolve) => {
    timer = setTimeout(() => resolve(false), CHECK_TIMEOUT_MS);
  });
  try {
    return await Promise.race([Promise.resolve().then(check).catch(() => false), timeout]);
  } finally {
    clearTimeout(timer);
  }
}
