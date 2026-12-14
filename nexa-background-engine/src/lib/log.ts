// Structured (single-line JSON) logging for the Worker.
// Output is emitted via console.log so it flows to Cloudflare's logging /
// observability pipeline. Level filtering is applied locally.

export type LogLevel = "debug" | "info" | "warn" | "error";

const LEVEL_ORDER: Record<LogLevel, number> = {
  debug: 10,
  info: 20,
  warn: 30,
  error: 40,
};

export interface LogContext {
  traceId?: string;
  [key: string]: unknown;
}

export interface Logger {
  debug(msg: string, ctx?: LogContext): void;
  info(msg: string, ctx?: LogContext): void;
  warn(msg: string, ctx?: LogContext): void;
  error(msg: string, ctx?: LogContext): void;
}

export function makeLogger(
  env: Pick<Env, "SERVICE_NAME" | "ENVIRONMENT">,
  level: LogLevel,
): Logger {
  const min = LEVEL_ORDER[level] ?? 20;

  const emit = (l: LogLevel, msg: string, ctx?: LogContext): void => {
    if (LEVEL_ORDER[l] < min) return;
    const entry = {
      ts: new Date().toISOString(),
      level: l,
      service: env.SERVICE_NAME,
      environment: env.ENVIRONMENT,
      msg,
      ...ctx,
    };
    // Structured single-line JSON log line.
    console.log(JSON.stringify(entry));
  };

  return {
    debug: (m, c) => emit("debug", m, c),
    info: (m, c) => emit("info", m, c),
    warn: (m, c) => emit("warn", m, c),
    error: (m, c) => emit("error", m, c),
  };
}
