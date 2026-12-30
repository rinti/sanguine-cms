import type { Readable, Writable } from "node:stream";
import { redactDiagnosticText } from "./redact.js";
import type { McpServer } from "./server.js";

export const DEFAULT_MAX_LINE_BYTES = 32 * 1024 * 1024;

export interface StdioTransportOptions {
  readonly input: Readable;
  readonly output: Writable;
  readonly errorOutput: Writable;
  readonly secrets: readonly string[];
  readonly maxLineBytes?: number;
}

export function createDiagnosticLogger(
  errorOutput: Writable,
  secrets: readonly string[],
): (message: string) => void {
  return (message: string) => {
    const safe = redactDiagnosticText(message, secrets);
    errorOutput.write(`[sanguine-mcp] ${safe}\n`);
  };
}

export function runStdioTransport(
  server: McpServer,
  options: StdioTransportOptions,
): Promise<void> {
  const { input, output, errorOutput, secrets } = options;
  const maxLineBytes = options.maxLineBytes ?? DEFAULT_MAX_LINE_BYTES;
  const log = createDiagnosticLogger(errorOutput, secrets);

  return new Promise<void>((resolve, reject) => {
    let buffer = "";
    let bufferBytes = 0;
    let discarding = false;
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

    const writeResponse = async (response: unknown) => {
      const payload = `${JSON.stringify(response)}\n`;
      if (!output.write(payload)) {
        await new Promise<void>((drainResolve) => {
          output.once("drain", drainResolve);
        });
      }
    };

    const enqueueOversizedError = () => {
      chain = chain
        .then(async () => {
          await writeResponse({
            jsonrpc: "2.0",
            id: null,
            error: {
              code: -32600,
              message: `Invalid Request: message line exceeds maximum size (${maxLineBytes} bytes)`,
            },
          });
        })
        .catch((error: unknown) => {
          const msg = error instanceof Error ? error.message : String(error);
          log(`Transport processing error: ${msg}`);
        });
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
            await writeResponse(response);
          }
        })
        .catch((error: unknown) => {
          const msg = error instanceof Error ? error.message : String(error);
          log(`Transport processing error: ${msg}`);
        });
    };

    input.setEncoding("utf8");

    input.on("data", (chunk: string) => {
      let start = 0;
      while (start < chunk.length) {
        const newlineIndex = chunk.indexOf("\n", start);
        if (newlineIndex === -1) {
          if (!discarding) {
            const tail = chunk.slice(start);
            const tailBytes = Buffer.byteLength(tail, "utf8");
            if (bufferBytes + tailBytes > maxLineBytes) {
              buffer = "";
              bufferBytes = 0;
              discarding = true;
            } else {
              buffer += tail;
              bufferBytes += tailBytes;
            }
          }
          break;
        }
        if (discarding) {
          discarding = false;
          enqueueOversizedError();
        } else {
          const part = chunk.slice(start, newlineIndex);
          const partBytes = Buffer.byteLength(part, "utf8");
          if (bufferBytes + partBytes > maxLineBytes) {
            buffer = "";
            bufferBytes = 0;
            enqueueOversizedError();
          } else {
            const line = buffer + part;
            buffer = "";
            bufferBytes = 0;
            enqueueLine(line);
          }
        }
        start = newlineIndex + 1;
      }
    });

    input.on("end", () => {
      if (discarding) {
        discarding = false;
        enqueueOversizedError();
      } else if (buffer.length > 0) {
        enqueueLine(buffer);
        buffer = "";
        bufferBytes = 0;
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
