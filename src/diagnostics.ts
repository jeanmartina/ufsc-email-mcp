import dns from 'node:dns/promises';
import net from 'node:net';
import tls from 'node:tls';

import { missingConfigKeys, type Config } from './config.js';
import { asMailError, type ConnectionHealthSnapshot, type ImapClient } from './imap.js';

export interface DnsDiagnosticResult {
  ok: boolean;
  host: string;
  duration_ms: number;
  addresses: Array<{ address: string; family: 4 | 6 }>;
  error_code?: string | undefined;
  error?: string | undefined;
}

export interface TcpProbeResult {
  address: string;
  family: 4 | 6;
  port: number;
  ok: boolean;
  duration_ms: number;
  error_code?: string | undefined;
  error?: string | undefined;
}

export interface TlsDiagnosticResult {
  ok: boolean;
  mode: string;
  host: string;
  port: number;
  duration_ms: number;
  protocol?: string | undefined;
  cipher?: string | undefined;
  authorized?: boolean | undefined;
  authorization_error?: string | undefined;
  certificate?: {
    subject_cn?: string | undefined;
    issuer_cn?: string | undefined;
    valid_from?: string | undefined;
    valid_to?: string | undefined;
    days_remaining?: number | undefined;
  } | undefined;
  imap_greeting?: string | undefined;
  error_code?: string | undefined;
  error?: string | undefined;
}

export interface ImapAuthDiagnosticResult {
  ok: boolean;
  skipped?: boolean | undefined;
  duration_ms: number;
  mailbox: string;
  messages?: number | undefined;
  unseen?: number | undefined;
  uid_validity?: string | undefined;
  error_category?: string | undefined;
  error_code?: string | undefined;
  error?: string | undefined;
}

export interface DiagnosticReport {
  status: 'healthy' | 'degraded' | 'unhealthy';
  checked_at: string;
  configuration: {
    ok: boolean;
    host?: string | undefined;
    port: number;
    tls: string;
    insecure_tls: boolean;
    user_configured: boolean;
    password_configured: boolean;
    default_mailbox: string;
    missing_keys: string[];
  };
  connection_state: ConnectionHealthSnapshot;
  dns?: DnsDiagnosticResult | undefined;
  tcp?: {
    ok: boolean;
    probes: TcpProbeResult[];
  } | undefined;
  tls?: TlsDiagnosticResult | undefined;
  imap?: ImapAuthDiagnosticResult | undefined;
}

export interface DiagnosticsOptions {
  /** Whether to run live network probes (DNS/TCP/TLS). Defaults to true when IMAP_HOST is set. */
  probeNetwork?: boolean | undefined;
  /** Whether to verify IMAP login + NOOP + STATUS. Defaults to true. */
  probeImap?: boolean | undefined;
  /** Per-probe timeout in milliseconds. Defaults to 5000. */
  timeoutMs?: number | undefined;
}

async function probeTcp(
  address: string,
  family: 4 | 6,
  port: number,
  timeoutMs: number
): Promise<TcpProbeResult> {
  const started = Date.now();
  return new Promise<TcpProbeResult>((resolve) => {
    let settled = false;
    const finish = (res: TcpProbeResult) => {
      if (settled) return;
      settled = true;
      resolve(res);
    };
    const socket = net.connect({ host: address, port, family, timeout: timeoutMs });
    socket.once('connect', () => {
      const duration_ms = Date.now() - started;
      socket.destroy();
      finish({ address, family, port, ok: true, duration_ms });
    });
    socket.once('timeout', () => {
      const duration_ms = Date.now() - started;
      socket.destroy();
      finish({
        address,
        family,
        port,
        ok: false,
        duration_ms,
        error_code: 'ETIMEDOUT',
        error: `TCP connect timed out after ${timeoutMs}ms`,
      });
    });
    socket.once('error', (err: NodeJS.ErrnoException) => {
      const duration_ms = Date.now() - started;
      socket.destroy();
      finish({
        address,
        family,
        port,
        ok: false,
        duration_ms,
        error_code: err.code,
        error: err.message,
      });
    });
  });
}

async function probeImplicitTls(
  host: string,
  port: number,
  preferredAddress: string | undefined,
  preferredFamily: 4 | 6 | undefined,
  insecureTls: boolean,
  timeoutMs: number
): Promise<TlsDiagnosticResult> {
  const started = Date.now();
  return new Promise<TlsDiagnosticResult>((resolve) => {
    let settled = false;
    const finish = (res: TlsDiagnosticResult) => {
      if (settled) return;
      settled = true;
      resolve(res);
    };

    const tlsOpts: tls.ConnectionOptions = {
      host: preferredAddress ?? host,
      port,
      servername: host,
      rejectUnauthorized: !insecureTls,
      timeout: timeoutMs,
    };
    const socket = tls.connect(tlsOpts);

    const timer = setTimeout(() => {
      socket.destroy();
      finish({
        ok: false,
        mode: 'implicit',
        host,
        port,
        duration_ms: Date.now() - started,
        error_code: 'ETIMEDOUT',
        error: `TLS handshake timed out after ${timeoutMs}ms`,
      });
    }, timeoutMs);
    timer.unref?.();

    socket.once('secureConnect', () => {
      const cert = socket.getPeerCertificate();
      const validToMs = cert?.valid_to ? Date.parse(cert.valid_to) : Number.NaN;
      const daysRemaining = Number.isFinite(validToMs)
        ? Math.floor((validToMs - Date.now()) / 86_400_000)
        : undefined;
      const base: TlsDiagnosticResult = {
        ok: socket.authorized || insecureTls,
        mode: 'implicit',
        host,
        port,
        duration_ms: Date.now() - started,
        protocol: socket.getProtocol() ?? undefined,
        cipher: socket.getCipher()?.name,
        authorized: socket.authorized,
        authorization_error: socket.authorizationError
          ? String(socket.authorizationError)
          : undefined,
        certificate: cert && Object.keys(cert).length > 0
          ? {
              subject_cn:
                typeof cert.subject?.CN === 'string'
                  ? cert.subject.CN
                  : undefined,
              issuer_cn:
                typeof cert.issuer?.CN === 'string'
                  ? cert.issuer.CN
                  : undefined,
              valid_from: cert.valid_from,
              valid_to: cert.valid_to,
              days_remaining: daysRemaining,
            }
          : undefined,
      };

      const greetingTimer = setTimeout(() => {
        clearTimeout(timer);
        socket.destroy();
        finish(base);
      }, Math.min(2000, timeoutMs));
      greetingTimer.unref?.();

      socket.once('data', (chunk: Buffer) => {
        clearTimeout(greetingTimer);
        clearTimeout(timer);
        base.imap_greeting = chunk.toString('utf8').trim().slice(0, 300);
        try {
          socket.write('a001 LOGOUT\r\n');
          socket.end();
        } catch {
          socket.destroy();
        }
        finish(base);
      });
    });

    socket.once('error', (err: NodeJS.ErrnoException) => {
      clearTimeout(timer);
      socket.destroy();
      finish({
        ok: false,
        mode: 'implicit',
        host,
        port,
        duration_ms: Date.now() - started,
        error_code: err.code,
        error: err.message,
      });
    });
  });
}

export async function runImapDiagnostics(
  config: Config,
  client: ImapClient,
  options: DiagnosticsOptions = {}
): Promise<DiagnosticReport> {
  const timeoutMs = Math.max(1000, Math.min(15_000, options.timeoutMs ?? 5000));
  const missing = missingConfigKeys(config);
  const host = config.imap.host;
  const port = config.imap.port;
  const tlsMode = config.imap.tls;
  const shouldProbeNetwork =
    options.probeNetwork ?? (host !== undefined && host.trim() !== '');
  const shouldProbeImap = options.probeImap ?? true;

  const report: DiagnosticReport = {
    status: 'healthy',
    checked_at: new Date().toISOString(),
    configuration: {
      ok: missing.length === 0,
      ...(host !== undefined ? { host } : {}),
      port,
      tls: tlsMode,
      insecure_tls: config.imap.insecureTls,
      user_configured: Boolean(config.imap.user),
      password_configured: Boolean(config.imap.password),
      default_mailbox: config.imap.mailbox,
      missing_keys: missing,
    },
    connection_state: client.getConnectionHealthSnapshot(),
  };

  let preferredAddress: string | undefined;
  let preferredFamily: 4 | 6 | undefined;

  if (shouldProbeNetwork && host) {
    // 1. DNS
    const dnsStart = Date.now();
    try {
      const records = await dns.lookup(host, { all: true });
      const addresses = records
        .filter((r) => r.family === 4 || r.family === 6)
        .map((r) => ({ address: r.address, family: r.family as 4 | 6 }));
      report.dns = {
        ok: addresses.length > 0,
        host,
        duration_ms: Date.now() - dnsStart,
        addresses,
      };
    } catch (err) {
      const e = err as NodeJS.ErrnoException;
      report.dns = {
        ok: false,
        host,
        duration_ms: Date.now() - dnsStart,
        addresses: [],
        error_code: e.code,
        error: e.message,
      };
    }

    // 2. TCP (probe first IPv4 and first IPv6 separately to expose IPv4/IPv6 asymmetry)
    if (report.dns.ok) {
      const toProbe: Array<{ address: string; family: 4 | 6 }> = [];
      const v4 = report.dns.addresses.find((a) => a.family === 4);
      const v6 = report.dns.addresses.find((a) => a.family === 6);
      if (v4) toProbe.push(v4);
      if (v6) toProbe.push(v6);

      const probes = await Promise.all(
        toProbe.map((entry) =>
          probeTcp(entry.address, entry.family, port, timeoutMs)
        )
      );
      const firstOk = probes.find((p) => p.ok);
      if (firstOk) {
        preferredAddress = firstOk.address;
        preferredFamily = firstOk.family;
      }
      report.tcp = {
        ok: probes.some((p) => p.ok),
        probes,
      };
    } else {
      report.tcp = { ok: false, probes: [] };
    }

    // 3. TLS (when TCP succeeded and TLS is enabled)
    if (report.tcp.ok) {
      if (tlsMode === 'implicit') {
        report.tls = await probeImplicitTls(
          host,
          port,
          preferredAddress,
          preferredFamily,
          config.imap.insecureTls,
          timeoutMs
        );
      } else {
        report.tls = {
          ok: true,
          mode: tlsMode,
          host,
          port,
          duration_ms: 0,
        };
      }
    } else {
      report.tls = {
        ok: false,
        mode: tlsMode,
        host,
        port,
        duration_ms: 0,
        error_code: report.tcp.probes[0]?.error_code ?? 'TCP_UNREACHABLE',
        error: 'Skipped TLS probe because TCP connection failed',
      };
    }
  }

  // 4. IMAP Auth & Mailbox Access (strictly respects auth lockout guard!)
  if (shouldProbeImap && report.configuration.ok) {
    const snap = client.getConnectionHealthSnapshot();
    const imapStart = Date.now();
    if (snap.auth_cooldown_active) {
      report.imap = {
        ok: false,
        skipped: true,
        duration_ms: 0,
        mailbox: config.imap.mailbox,
        error_category: 'backoff',
        error_code: 'AUTHENTICATIONFAILED',
        error: `Authentication cooldown active until ${snap.auth_cooldown_next_attempt_at}; skipped login probe to protect account from lockout.`,
      };
    } else {
      try {
        const res = await client.withMailbox(
          config.imap.mailbox,
          true,
          async (conn, path) => {
            const st = await conn.status(path, {
              messages: true,
              unseen: true,
              uidValidity: true,
            });
            const uv =
              st.uidValidity ??
              (conn.mailbox !== false ? conn.mailbox.uidValidity : undefined);
            return {
              messages: st.messages,
              unseen: st.unseen,
              uidValidity: uv !== undefined ? String(uv) : undefined,
            };
          },
          { stage: 'diagnose_imap' }
        );
        report.imap = {
          ok: true,
          duration_ms: Date.now() - imapStart,
          mailbox: config.imap.mailbox,
          messages: res.messages,
          unseen: res.unseen,
          uid_validity: res.uidValidity,
        };
      } catch (err) {
        const wrapped = asMailError(err, { stage: 'diagnose_imap' });
        report.imap = {
          ok: false,
          duration_ms: Date.now() - imapStart,
          mailbox: config.imap.mailbox,
          error_category: wrapped.details.category,
          error_code: wrapped.code,
          error: wrapped.message,
        };
      }
    }
  }

  report.connection_state = client.getConnectionHealthSnapshot();

  // Compute overall status
  const coreFailed =
    !report.configuration.ok ||
    (report.dns !== undefined && !report.dns.ok) ||
    (report.tcp !== undefined && !report.tcp.ok) ||
    (report.tls !== undefined && !report.tls.ok) ||
    (report.imap !== undefined && !report.imap.ok);

  const partialTcpFailure =
    report.tcp !== undefined &&
    report.tcp.ok &&
    report.tcp.probes.some((p) => !p.ok);

  report.status = coreFailed
    ? 'unhealthy'
    : partialTcpFailure
      ? 'degraded'
      : 'healthy';

  return report;
}
