#!/usr/bin/env node

import { collectSecretsFromEnv, ConfigError, parseConfig } from "./config.js";
import { SanguineHttpClient } from "./http.js";
import { McpServer } from "./server.js";
import { createDiagnosticLogger, runStdioTransport } from "./stdio.js";

async function main(): Promise<void> {
  const rawSecrets = collectSecretsFromEnv(process.env);
  const log = createDiagnosticLogger(process.stderr, rawSecrets);

  let config;
  try {
    config = parseConfig(process.env);
  } catch (error) {
    const message = error instanceof Error ? error.message : "Invalid configuration";
    log(`Configuration error: ${message}`);
    process.exitCode = error instanceof ConfigError ? 2 : 1;
    return;
  }

  const client = new SanguineHttpClient(config);
  const server = new McpServer(config, client, log);

  const onSignal = (signal: NodeJS.Signals) => {
    log(`Received ${signal}, shutting down`);
    process.stdin.pause();
    process.exit(0);
  };
  process.once("SIGINT", onSignal);
  process.once("SIGTERM", onSignal);

  log(`Ready (api=${config.apiUrl} timeout_ms=${config.requestTimeoutMs})`);

  await runStdioTransport(server, {
    input: process.stdin,
    output: process.stdout,
    errorOutput: process.stderr,
    secrets: config.secrets,
  });
}

main().catch((error: unknown) => {
  const rawSecrets = collectSecretsFromEnv(process.env);
  const log = createDiagnosticLogger(process.stderr, rawSecrets);
  const message = error instanceof Error ? error.message : "Fatal error";
  log(`Fatal error: ${message}`);
  process.exitCode = 1;
});
