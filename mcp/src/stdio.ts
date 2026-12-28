import type { Readable, Writable } from "node:stream";
import { redactText } from "./redact.js";
import type { McpServer } from "./server.js";

export interface StdioTransportOptions {
  readonly input: Readable;
  readonly output: Writable;
  readonly errorOutput: Writable;
  readonly secrets: readonly string[];
}

export function createDiagnosticLogger(
  errorOutput: Writable,
  secrets: readonly string[],
): (message: string) => void {
  return (message: string) => {
    const safe = redactText(message, secrets);
    errorOutput.write(`[sanguine-mcp] ${safe}\n`);
  };
}

export function runStdioTransport(
  server: McpServer,
  options: StdioTransportOptions,
): Promise<void> {
  const { input, output, errorOutput, secrets } = options;
  const log = createDiagnosticLogger(errorOutput, secrets);

  return new Promise<void>((resolve, reject) => {
    let buffer = "";
    let chain = Promise.resolve();
    let settled = false;

    const finish = (err?: Error) => {
      if (settled) {
        return;
      }
      settled = true;
      if (err) {
        reject(err);
      } else {
        resolve();
      }
    };

    const enqueueLine = (rawLine: string) => {
      const line = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;
      if (line.trim().length === 0) {
        return;
      }
      chain = chain
        .then(async () => {
          const response = await server.handleRawLine(line);
          if (response !== null) {
            const payload = `${JSON.stringify(response)}\n`;
            if (!output.write(payload)) {
              await new Promise<void>((drainResolve) => {
                output.once("drain", drainResolve);
              });
            }
          }
        })
        .catch((error: unknown) => {
          const msg = error instanceof Error ? error.message : String(error);
          log(`Transport processing error: ${msg}`);
        });
    };

    input.setEncoding("utf8");

    input.on("data", (chunk: string) => {
      buffer += chunk;
      let newlineIndex = buffer.indexOf("\n");
      while (newlineIndex !== -1) {
        const line = buffer.slice(0, newlineIndex);
        buffer = buffer.slice(newlineIndex + 1);
        enqueueLine(line);
        newlineIndex = buffer.indexOf("\n");
      }
    });

    input.on("end", () => {
      if (buffer.length > 0) {
        enqueueLine(buffer);
        buffer = "";
      }
      void chain.then(() => finish());
    });

    input.on("error", (error: Error) => {
      log(`Input stream error: ${error.message}`);
      finish(error);
    });

    output.on("error", (error: Error) => {
      log(`Output stream error: ${error.message}`);
      finish(error);
    });
  });
}
