// Deepgram Flux prerecorded transcription over the /v2/listen WebSocket.
//
// Flux models (flux-general-en, flux-general-multi, ...) are rejected by the
// prerecorded REST endpoint (`V2_MODEL_ON_V1_LISTEN_ENDPOINT`), so voice-note
// buffers are decoded to raw 16 kHz mono linear16 PCM and streamed through a
// one-shot WebSocket session that closes after `CloseStream`.
import { spawn } from "node:child_process";
import type {
  AudioTranscriptionRequest,
  AudioTranscriptionResult,
} from "openclaw/plugin-sdk/media-understanding";
import { requireTranscriptionText } from "openclaw/plugin-sdk/provider-http";
import { asOptionalRecord } from "openclaw/plugin-sdk/string-coerce-runtime";
import WebSocket from "ws";
import { DEFAULT_DEEPGRAM_AUDIO_BASE_URL } from "./audio-constants.js";

const DEEPGRAM_FLUX_SAMPLE_RATE = 16_000;
const FLUX_AUDIO_CHUNK_BYTES = 8_192;
const FLUX_MAX_DECODED_AUDIO_BYTES = 256 * 1024 * 1024;

// Query params Flux understands. Prerecorded (nova) options such as
// `smart_format`, `punctuate`, or `detect_language` are rejected by the Flux
// endpoint, so only known-safe params are forwarded from providerOptions.
const FLUX_QUERY_ALLOWLIST = new Set([
  "eot_threshold",
  "eager_eot_threshold",
  "eot_timeout_ms",
  "keyterm",
  "language_hint",
  "redact",
  "tag",
  "mip_opt_out",
]);

export function isDeepgramFluxModel(model?: string): boolean {
  const trimmed = model?.trim().toLowerCase();
  return Boolean(trimmed && /^flux([-.]|$)/.test(trimmed));
}

/** Decodes any ffmpeg-readable audio buffer to raw 16 kHz mono s16le PCM. */
async function decodeAudioToLinear16Pcm(
  buffer: Buffer,
  options: { signal?: AbortSignal; timeoutMs: number },
): Promise<Buffer> {
  if (options.signal?.aborted) {
    throw new Error("Audio transcription aborted");
  }
  return await new Promise<Buffer>((resolve, reject) => {
    const child = spawn(
      "ffmpeg",
      [
        "-hide_banner",
        "-loglevel",
        "error",
        "-i",
        "pipe:0",
        "-f",
        "s16le",
        "-acodec",
        "pcm_s16le",
        "-ac",
        "1",
        "-ar",
        String(DEEPGRAM_FLUX_SAMPLE_RATE),
        "pipe:1",
      ],
      { stdio: ["pipe", "pipe", "pipe"] },
    );
    const stdout: Buffer[] = [];
    const stderr: Buffer[] = [];
    let stdoutBytes = 0;
    let settled = false;
    let pendingError: Error | undefined;

    const cleanup = () => {
      clearTimeout(timer);
      options.signal?.removeEventListener("abort", onAbort);
    };
    const terminate = (error: Error) => {
      if (settled || pendingError) {
        return;
      }
      pendingError = error;
      child.kill("SIGKILL");
    };
    const onAbort = () => {
      terminate(new Error("Audio transcription aborted"));
    };
    const timer = setTimeout(
      () => terminate(new Error("Audio transcription failed: Deepgram Flux timeout")),
      Math.max(1, options.timeoutMs),
    );
    options.signal?.addEventListener("abort", onAbort, { once: true });

    child.stdout.on("data", (chunk: Buffer) => {
      if (pendingError) {
        return;
      }
      stdoutBytes += chunk.byteLength;
      if (stdoutBytes > FLUX_MAX_DECODED_AUDIO_BYTES) {
        terminate(new Error("Audio transcription failed: decoded audio exceeds size limit"));
        return;
      }
      stdout.push(chunk);
    });
    child.stderr.on("data", (chunk: Buffer) => stderr.push(chunk));
    child.on("error", (error) => {
      const code = "code" in error ? error.code : undefined;
      pendingError ??=
        code === "ENOENT"
          ? new Error("Audio transcription failed: ffmpeg is required for Deepgram Flux models")
          : error;
    });
    child.on("close", (code) => {
      if (settled) {
        return;
      }
      settled = true;
      cleanup();
      if (pendingError) {
        reject(pendingError);
        return;
      }
      if (code !== 0) {
        const detail = Buffer.concat(stderr).toString("utf8").trim();
        reject(
          new Error(
            `Audio transcription failed: ffmpeg exited with code ${code}${detail ? `: ${detail}` : ""}`,
          ),
        );
        return;
      }
      resolve(Buffer.concat(stdout));
    });
    child.stdin.on("error", (error: NodeJS.ErrnoException) => {
      if (error.code !== "EPIPE") {
        terminate(error);
      }
    });
    child.stdin.end(buffer);
  });
}

async function decodeWithDeadline(params: {
  buffer: Buffer;
  decodePcm: (buffer: Buffer) => Promise<Buffer>;
  signal?: AbortSignal;
  timeoutMs: number;
}): Promise<Buffer> {
  return await new Promise<Buffer>((resolve, reject) => {
    let settled = false;
    const finish = (outcome: { value?: Buffer; error?: unknown }) => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timer);
      params.signal?.removeEventListener("abort", onAbort);
      if (outcome.error !== undefined) {
        reject(
          outcome.error instanceof Error
            ? outcome.error
            : new Error("Audio transcription failed while decoding audio", {
                cause: outcome.error,
              }),
        );
      } else {
        resolve(outcome.value ?? Buffer.alloc(0));
      }
    };
    const onAbort = () => finish({ error: new Error("Audio transcription aborted") });
    const timer = setTimeout(
      () => finish({ error: new Error("Audio transcription failed: Deepgram Flux timeout") }),
      Math.max(1, params.timeoutMs),
    );
    params.signal?.addEventListener("abort", onAbort, { once: true });
    void Promise.resolve()
      .then(() => params.decodePcm(params.buffer))
      .then(
        (value) => finish({ value }),
        (error: unknown) => finish({ error }),
      );
  });
}

function buildDeepgramFluxWsUrl(params: {
  baseUrl?: string;
  model: string;
  query?: Record<string, string | number | boolean>;
}): string {
  const raw = params.baseUrl?.trim() || DEFAULT_DEEPGRAM_AUDIO_BASE_URL;
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new Error("Invalid Deepgram baseUrl: value is not a valid URL");
  }
  if (url.protocol === "http:") {
    url.protocol = "ws:";
  } else if (url.protocol === "https:") {
    url.protocol = "wss:";
  } else if (url.protocol !== "ws:" && url.protocol !== "wss:") {
    throw new Error(
      `Invalid Deepgram baseUrl: unsupported scheme "${url.protocol}" (expected http, https, ws, or wss)`,
    );
  }
  // Flux lives on the v2 API: rewrite a trailing /v1 base path, and append
  // /v2 to a bare host so the default REST base URL keeps working.
  const basePath = url.pathname.replace(/\/+$/, "");
  const v2Path = basePath === "" ? "/v2" : basePath.replace(/\/v1$/, "/v2");
  url.pathname = `${v2Path}/listen`;
  url.searchParams.set("model", params.model);
  url.searchParams.set("encoding", "linear16");
  url.searchParams.set("sample_rate", String(DEEPGRAM_FLUX_SAMPLE_RATE));
  if (params.query) {
    for (const [key, value] of Object.entries(params.query)) {
      if (value === undefined || !FLUX_QUERY_ALLOWLIST.has(key)) {
        continue;
      }
      url.searchParams.set(key, String(value));
    }
  }
  return url.toString();
}

type FluxTurnEvent = {
  type?: string;
  event?: string;
  transcript?: string;
  error?: unknown;
  description?: string;
  message?: string;
};

function readFluxErrorDetail(event: FluxTurnEvent): string {
  const nested = asOptionalRecord(event.error);
  const detail =
    event.description ??
    event.message ??
    (typeof nested?.message === "string" ? nested.message : undefined);
  return detail ?? "Deepgram Flux transcription error";
}

type DeepgramFluxSocketFactory = (url: string, headers: Record<string, string>) => WebSocket;

const defaultSocketFactory: DeepgramFluxSocketFactory = (url, headers) =>
  new WebSocket(url, { headers });

async function sendFluxFrame(
  socket: WebSocket,
  data: Buffer | string,
  onSent?: () => void,
): Promise<void> {
  return await new Promise<void>((resolve, reject) => {
    try {
      socket.send(data, (error) => {
        if (error) {
          reject(error);
          return;
        }
        onSent?.();
        resolve();
      });
    } catch (error) {
      reject(error instanceof Error ? error : new Error(String(error)));
    }
  });
}

export async function transcribeDeepgramFluxAudio(
  params: AudioTranscriptionRequest & {
    createSocket?: DeepgramFluxSocketFactory;
    decodePcm?: (buffer: Buffer) => Promise<Buffer>;
  },
): Promise<AudioTranscriptionResult> {
  const model = params.model?.trim();
  if (!model) {
    throw new Error("Deepgram Flux transcription requires a model id");
  }
  if (params.signal?.aborted) {
    throw new Error("Audio transcription aborted");
  }
  const timeoutMs = Math.max(1, params.timeoutMs);
  const deadline = Date.now() + timeoutMs;
  const pcm = params.decodePcm
    ? await decodeWithDeadline({
        buffer: params.buffer,
        decodePcm: params.decodePcm,
        signal: params.signal,
        timeoutMs,
      })
    : await decodeAudioToLinear16Pcm(params.buffer, { signal: params.signal, timeoutMs });
  if (pcm.byteLength === 0) {
    throw new Error("Audio transcription failed: decoded audio is empty");
  }
  const remainingTimeoutMs = deadline - Date.now();
  if (remainingTimeoutMs <= 0) {
    throw new Error("Audio transcription failed: Deepgram Flux timeout");
  }
  const url = buildDeepgramFluxWsUrl({
    baseUrl: params.baseUrl,
    model,
    query: params.query,
  });

  const headers: Record<string, string> = { authorization: `Token ${params.apiKey}` };
  for (const [key, value] of Object.entries(params.headers ?? {})) {
    headers[key.toLowerCase()] = value;
  }

  const createSocket = params.createSocket ?? defaultSocketFactory;
  const transcript = await new Promise<string>((resolve, reject) => {
    // oxlint-disable-next-line no-warning-comments -- architectural seam is intentionally deferred
    // TODO(review): route request proxy/TLS overrides through a plugin-sdk WebSocket seam
    const socket = createSocket(url, headers);
    const finalizedTurns: string[] = [];
    let lastPartial = "";
    let settled = false;
    let closeStreamSent = false;

    const settle = (outcome: { text?: string; error?: Error }) => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timer);
      params.signal?.removeEventListener("abort", onAbort);
      try {
        socket.terminate();
      } catch {}
      if (outcome.error) {
        reject(outcome.error);
      } else {
        resolve(outcome.text ?? "");
      }
    };

    const timer = setTimeout(() => {
      settle({ error: new Error("Audio transcription failed: Deepgram Flux timeout") });
    }, remainingTimeoutMs);

    const onAbort = () => {
      settle({ error: new Error("Audio transcription aborted") });
    };
    params.signal?.addEventListener("abort", onAbort, { once: true });
    if (params.signal?.aborted) {
      onAbort();
      return;
    }

    const joinedTranscript = () => {
      const parts = [...finalizedTurns];
      if (lastPartial) {
        parts.push(lastPartial);
      }
      return parts
        .map((part) => part.trim())
        .filter(Boolean)
        .join(" ");
    };

    socket.on("open", () => {
      void (async () => {
        try {
          for (let offset = 0; offset < pcm.byteLength; offset += FLUX_AUDIO_CHUNK_BYTES) {
            await sendFluxFrame(socket, pcm.subarray(offset, offset + FLUX_AUDIO_CHUNK_BYTES));
            if (settled) {
              return;
            }
          }
          await sendFluxFrame(socket, JSON.stringify({ type: "CloseStream" }), () => {
            closeStreamSent = true;
          });
        } catch (error) {
          settle({
            error: new Error(
              `Audio transcription failed: ${error instanceof Error ? error.message : String(error)}`,
            ),
          });
        }
      })();
    });

    socket.on("message", (data) => {
      let event: FluxTurnEvent;
      try {
        const bytes = Array.isArray(data)
          ? Buffer.concat(data)
          : Buffer.isBuffer(data)
            ? data
            : Buffer.from(new Uint8Array(data));
        event = JSON.parse(bytes.toString("utf8"));
      } catch {
        settle({ error: new Error("Audio transcription failed: malformed JSON response") });
        return;
      }
      if (event.type === "Error" || event.type === "error") {
        settle({
          error: new Error(`Audio transcription failed: ${readFluxErrorDetail(event)}`),
        });
        return;
      }
      if (event.type !== "TurnInfo" || typeof event.transcript !== "string") {
        return;
      }
      if (event.event === "EndOfTurn") {
        finalizedTurns.push(event.transcript);
        lastPartial = "";
      } else {
        lastPartial = event.transcript;
      }
    });

    socket.on("error", (error) => {
      settle({
        error: new Error(
          `Audio transcription failed: ${error instanceof Error ? error.message : String(error)}`,
        ),
      });
    });

    socket.on("close", (code, reason) => {
      if (!closeStreamSent) {
        settle({
          error: new Error(
            "Audio transcription failed: Deepgram Flux WebSocket closed before CloseStream flush completed",
          ),
        });
        return;
      }
      // Deepgram ends a flushed Flux session without a close code (1005, "no
      // status received"); only explicit non-normal codes indicate a lost turn.
      if (code !== 1000 && code !== 1005) {
        const detail = reason.toString().trim();
        settle({
          error: new Error(
            `Audio transcription failed: Deepgram Flux WebSocket closed abnormally (code ${code}${detail ? `: ${detail}` : ""})`,
          ),
        });
        return;
      }
      settle({ text: joinedTranscript() });
    });
  });

  return {
    text: requireTranscriptionText(
      transcript || undefined,
      "Audio transcription response missing transcript",
    ),
    model,
  };
}
