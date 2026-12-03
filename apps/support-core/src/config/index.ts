export interface SupportCoreConfig {
  readonly host: string;
  readonly port: number;
  readonly logLevel: string;
}

export function loadConfig(environment: NodeJS.ProcessEnv = process.env): SupportCoreConfig {
  const portText = environment["SUPPORT_CORE_PORT"] ?? "3000";
  const port = Number(portText);

  if (!Number.isInteger(port) || port < 1 || port > 65_535) {
    throw new Error("SUPPORT_CORE_PORT 必須是介於 1 與 65535 的整數");
  }

  return {
    host: environment["SUPPORT_CORE_HOST"] ?? "127.0.0.1",
    port,
    logLevel: environment["LOG_LEVEL"] ?? "info"
  };
}
