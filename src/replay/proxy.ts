/**
 * Allowlist HTTPS proxy for replay runs of real coding tools.
 *
 * Listens on 127.0.0.1 (random port). Accepts only `CONNECT host:443` to the
 * hosts of the chosen model API (e.g. api.anthropic.com) and tunnels bytes
 * without looking inside (TLS stays end-to-end; no certificate tricks).
 * Everything else (other hosts, other ports, plain HTTP) gets 403 and is
 * recorded, so the run record shows what the tool tried to reach.
 *
 * Enforcement depends on the sandbox (isolation.ts): on macOS the Seatbelt
 * profile lets the tool open ONLY this proxy's port, so the allowlist is real.
 * On Linux with bubblewrap the tool keeps the host network and is pointed at
 * the proxy with HTTPS_PROXY / https_proxy / ALL_PROXY / NODE_USE_ENV_PROXY,
 * which well-behaved programs honour; a program that opens sockets directly
 * is NOT stopped there. Reported as "proxy-cooperative" in every run record.
 *
 * Network-side file (node:net): allowlisted in test/no-network.test.ts and
 * unreachable from scan / harvest (import-graph test).
 */
import net from 'node:net';

export interface AllowlistProxy {
  port: number;
  /** Hosts refused so far (host:port), in first-seen order. */
  blocked(): string[];
  /** Hosts tunnelled so far. */
  allowed(): string[];
  close(): Promise<void>;
}

export interface ProxyOptions {
  /** Exact host names, or "*.example.com" for any subdomain. */
  hosts: readonly string[];
  /** Allowed ports. Default [443]. */
  ports?: readonly number[];
  /** Used by tests to tunnel to a local fake upstream instead of DNS. */
  resolveUpstream?: (host: string, port: number) => { host: string; port: number };
}

export function hostAllowed(host: string, allow: readonly string[]): boolean {
  const h = host.toLowerCase().replace(/\.$/, '');
  for (const a of allow) {
    const p = a.toLowerCase();
    if (p.startsWith('*.')) {
      if (h.endsWith(p.slice(1)) && h.length > p.length - 1) return true;
    } else if (h === p) return true;
  }
  return false;
}

/** Parse "host:port" (IPv6 in brackets allowed). */
export function parseAuthority(a: string): { host: string; port: number } | null {
  const m = /^\[([^\]]+)\]:(\d{1,5})$/.exec(a) ?? /^([^:\s]+):(\d{1,5})$/.exec(a);
  if (!m) return null;
  const port = Number(m[2]);
  if (!Number.isInteger(port) || port < 1 || port > 65535) return null;
  return { host: m[1] as string, port };
}

export function startAllowlistProxy(o: ProxyOptions): Promise<AllowlistProxy> {
  const ports = new Set(o.ports ?? [443]);
  const blocked: string[] = [];
  const allowed: string[] = [];
  const note = (list: string[], v: string): void => {
    if (!list.includes(v) && list.length < 200) list.push(v);
  };
  const sockets = new Set<net.Socket>();

  const server = net.createServer((client) => {
    sockets.add(client);
    client.on('close', () => sockets.delete(client));
    client.on('error', () => client.destroy());
    let buf = Buffer.alloc(0);
    const onData = (d: Buffer): void => {
      buf = Buffer.concat([buf, d]);
      const end = buf.indexOf('\r\n\r\n');
      if (end < 0) {
        if (buf.length > 16_384) client.destroy();
        return;
      }
      client.off('data', onData);
      const head = buf.subarray(0, end).toString('latin1');
      const rest = buf.subarray(end + 4);
      const [method = '', target = ''] = (head.split('\r\n')[0] ?? '').split(' ');
      const deny = (what: string): void => {
        note(blocked, what);
        client.end('HTTP/1.1 403 Forbidden\r\nContent-Type: text/plain\r\nConnection: close\r\n\r\nBlocked by Benchstick replay: only the model API is allowed.\n');
      };
      if (method.toUpperCase() !== 'CONNECT') {
        let host = target;
        try {
          host = new URL(target).host || target;
        } catch {
          // keep raw target
        }
        deny(`${method.toUpperCase()} ${host}`.slice(0, 200));
        return;
      }
      const auth = parseAuthority(target);
      if (!auth || !ports.has(auth.port) || !hostAllowed(auth.host, o.hosts)) {
        deny(target.slice(0, 200));
        return;
      }
      const up = o.resolveUpstream ? o.resolveUpstream(auth.host, auth.port) : auth;
      const upstream = net.connect(up.port, up.host);
      sockets.add(upstream);
      upstream.on('close', () => sockets.delete(upstream));
      upstream.once('connect', () => {
        note(allowed, target);
        client.write('HTTP/1.1 200 Connection Established\r\n\r\n');
        if (rest.length > 0) upstream.write(rest);
        client.pipe(upstream);
        upstream.pipe(client);
      });
      upstream.on('error', () => {
        if (!client.destroyed) client.end('HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\n\r\n');
        upstream.destroy();
      });
      client.on('close', () => upstream.destroy());
    };
    client.on('data', onData);
  });

  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      const port = typeof addr === 'object' && addr ? addr.port : 0;
      resolve({
        port,
        blocked: () => blocked.slice(),
        allowed: () => allowed.slice(),
        close: () =>
          new Promise<void>((r) => {
            for (const s of sockets) s.destroy();
            server.close(() => r());
          }),
      });
    });
  });
}

/** Environment variables that point well-behaved programs at the proxy. */
export function proxyEnv(port: number): Record<string, string> {
  const url = `http://127.0.0.1:${port}`;
  return {
    HTTPS_PROXY: url,
    https_proxy: url,
    HTTP_PROXY: url,
    http_proxy: url,
    ALL_PROXY: url,
    all_proxy: url,
    NO_PROXY: '',
    no_proxy: '',
    // Node 24's built-in fetch honours the variables above only with this set.
    NODE_USE_ENV_PROXY: '1',
  };
}
