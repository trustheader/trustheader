// Runtime entrypoint for the self-hosted intake sidecar: runs default IMAP mailbox polling
// when IMAP_HOST is configured and optional SMTP listening when SMTP_ENABLED=true.

import { readFileSync } from "node:fs";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";
import { IntakeCheckpointStore } from "./checkpoint.mjs";
import { isValidEnvelopeAddress, resolveMaxIntakeBytes } from "./client.mjs";
import { startImapPoller } from "./imap.mjs";
import { createSmtpListener } from "./smtp.mjs";

const TRUE_VALUES = new Set(["true", "1"]);
const VALID_TLS_MODES = new Set(["implicit", "starttls", "none"]);

function isTruthy(value) {
  return TRUE_VALUES.has(
    String(value ?? "")
      .trim()
      .toLowerCase(),
  );
}

function parsePort(rawValue, fallback, name) {
  if (rawValue === undefined || String(rawValue).trim() === "") return fallback;
  const trimmed = String(rawValue).trim();
  if (!/^[1-9]\d*$/u.test(trimmed)) {
    throw new Error(`${name} must be a port number between 1 and 65535.`);
  }
  const parsed = Number(trimmed);
  if (!Number.isSafeInteger(parsed) || parsed < 1 || parsed > 65535) {
    throw new Error(`${name} must be a port number between 1 and 65535.`);
  }
  return parsed;
}

function parsePollIntervalSeconds(rawValue) {
  if (rawValue === undefined || String(rawValue).trim() === "") return 60;
  const trimmed = String(rawValue).trim();
  if (!/^[1-9]\d*$/u.test(trimmed)) {
    throw new Error("IMAP_POLL_INTERVAL_SECONDS must be an integer >= 5.");
  }
  const parsed = Number(trimmed);
  if (!Number.isSafeInteger(parsed) || parsed < 5) {
    throw new Error("IMAP_POLL_INTERVAL_SECONDS must be an integer >= 5.");
  }
  return parsed;
}

/**
 * Validates and resolves self-hosted intake configuration from process environment.
 * Fails closed on partial or malformed IMAP/SMTP/limit settings.
 */
export function loadIntakeConfig(env) {
  const intakeToken = env.INTAKE_TOKEN?.trim();
  if (!intakeToken) {
    throw new Error("INTAKE_TOKEN is required.");
  }
  const rawIntakeUrl = env.INTAKE_URL?.trim() || "http://trustheader:8789";
  let parsedUrl;
  try {
    parsedUrl = new URL(rawIntakeUrl);
  } catch {
    throw new Error("INTAKE_URL must be a valid http:// or https:// URL.");
  }
  if (parsedUrl.protocol !== "http:" && parsedUrl.protocol !== "https:") {
    throw new Error("INTAKE_URL must use http:// or https://.");
  }

  const maxBytes = resolveMaxIntakeBytes(env.MAX_RAW_REPORT_BYTES);
  const reportingDomain = env.REPORTING_DOMAIN?.trim() || undefined;
  const dataDirectory = env.DATA_DIRECTORY?.trim() || "/data";
  const checkpointPath =
    env.INTAKE_STATE_PATH?.trim() || path.join(dataDirectory, "intake", "state.sqlite");

  let imap = null;
  const imapHost = env.IMAP_HOST?.trim();
  if (imapHost) {
    const user = env.IMAP_USER?.trim();
    const password = env.IMAP_PASSWORD;
    if (!user || !password) {
      throw new Error("IMAP_USER and IMAP_PASSWORD are required when IMAP_HOST is set.");
    }
    const tlsMode = (env.IMAP_TLS_MODE?.trim() || "implicit").toLowerCase();
    if (!VALID_TLS_MODES.has(tlsMode)) {
      throw new Error("IMAP_TLS_MODE must be implicit, starttls, or none.");
    }
    const defaultPort = tlsMode === "implicit" ? 993 : 143;
    const port = parsePort(env.IMAP_PORT, defaultPort, "IMAP_PORT");
    const mailbox = env.IMAP_MAILBOX?.trim() || "INBOX";
    const pollIntervalMs = parsePollIntervalSeconds(env.IMAP_POLL_INTERVAL_SECONDS) * 1000;
    const markSeen = isTruthy(env.IMAP_MARK_SEEN);
    const envelopeTo = env.IMAP_ENVELOPE_TO?.trim() || undefined;
    if (envelopeTo !== undefined && !isValidEnvelopeAddress(envelopeTo)) {
      throw new Error("IMAP_ENVELOPE_TO must be a valid email address.");
    }
    imap = {
      host: imapHost,
      port,
      tlsMode,
      user,
      password,
      mailbox,
      pollIntervalMs,
      markSeen,
      envelopeTo,
    };
  }

  let smtp = null;
  if (isTruthy(env.SMTP_ENABLED)) {
    const host = env.SMTP_HOST?.trim() || "0.0.0.0";
    const port = parsePort(env.SMTP_PORT, 2525, "SMTP_PORT");
    const hostname = env.SMTP_HOSTNAME?.trim() || reportingDomain || "localhost";
    const certFile = env.SMTP_TLS_CERT_FILE?.trim();
    const keyFile = env.SMTP_TLS_KEY_FILE?.trim();
    const requireTls = isTruthy(env.SMTP_REQUIRE_TLS);
    if ((certFile && !keyFile) || (!certFile && keyFile)) {
      throw new Error("SMTP_TLS_CERT_FILE and SMTP_TLS_KEY_FILE must both be set.");
    }
    if (requireTls && (!certFile || !keyFile)) {
      throw new Error("SMTP_REQUIRE_TLS requires SMTP_TLS_CERT_FILE and SMTP_TLS_KEY_FILE.");
    }
    smtp = {
      host,
      port,
      hostname,
      certFile: certFile || null,
      keyFile: keyFile || null,
      requireTls,
    };
  }

  return {
    intakeUrl: rawIntakeUrl,
    intakeToken,
    reportingDomain,
    maxBytes,
    checkpointPath,
    imap,
    smtp,
  };
}

/** Starts configured self-hosted intake adapters and returns a clean stop handle. */
export async function startSelfHostIntake(
  config,
  { log = (entry) => console.log(JSON.stringify(entry)), fetchImpl = globalThis.fetch } = {},
) {
  let checkpointStore = null;
  let imapPoller = null;
  let smtpListener = null;

  try {
    if (config.imap !== null) {
      checkpointStore = new IntakeCheckpointStore(config.checkpointPath);
      imapPoller = startImapPoller({
        ...config.imap,
        reportingDomain: config.reportingDomain,
        intakeUrl: config.intakeUrl,
        intakeToken: config.intakeToken,
        checkpointStore,
        maxBytes: config.maxBytes,
        fetchImpl,
        log,
      });
      log({
        event: "imap-poller-started",
        mailbox: config.imap.mailbox,
        tlsMode: config.imap.tlsMode,
        pollIntervalMs: config.imap.pollIntervalMs,
      });
    }

    if (config.smtp !== null) {
      const tlsConfig =
        config.smtp.certFile && config.smtp.keyFile
          ? {
              cert: readFileSync(config.smtp.certFile),
              key: readFileSync(config.smtp.keyFile),
            }
          : null;
      smtpListener = createSmtpListener({
        host: config.smtp.host,
        port: config.smtp.port,
        hostname: config.smtp.hostname,
        intakeUrl: config.intakeUrl,
        intakeToken: config.intakeToken,
        maxBytes: config.maxBytes,
        tls: tlsConfig,
        requireTls: config.smtp.requireTls,
        fetchImpl,
        log,
      });
      const bound = await smtpListener.start();
      log({
        event: "smtp-listener-started",
        port: bound.port,
        tlsConfigured: tlsConfig !== null,
        requireTls: config.smtp.requireTls,
      });
    }
  } catch (error) {
    if (imapPoller) await imapPoller.stop();
    if (smtpListener) await smtpListener.close();
    if (checkpointStore) checkpointStore.close();
    throw error;
  }

  return {
    checkpointStore,
    imapPoller,
    smtpListener,
    async stop() {
      if (imapPoller) await imapPoller.stop();
      if (smtpListener) await smtpListener.close();
      if (checkpointStore) checkpointStore.close();
    },
  };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const config = loadIntakeConfig(process.env);
  const log = (entry) => console.log(JSON.stringify(entry));
  const running = await startSelfHostIntake(config, { log });
  if (config.imap === null && config.smtp === null) {
    log({
      event: "intake-standby",
      detail:
        "No IMAP_HOST or SMTP_ENABLED configured; use POST /intake or the Cloudflare forwarding Worker.",
    });
  }
  const keepAlive =
    config.imap === null && config.smtp === null ? setInterval(() => {}, 60_000) : null;
  const shutdown = async () => {
    if (keepAlive !== null) clearInterval(keepAlive);
    await running.stop();
    process.exit(0);
  };
  process.once("SIGINT", () => void shutdown());
  process.once("SIGTERM", () => void shutdown());
}
