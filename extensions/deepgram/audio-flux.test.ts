// Deepgram tests cover Flux WebSocket audio transcription behavior.
import { EventEmitter } from "node:events";
import { describe, expect, it } from "vitest";
import { isDeepgramFluxModel, transcribeDeepgramFluxAudio } from "./audio-flux.js";
import { transcribeDeepgramAudio } from "./audio.js";

type SentFrame = { binary?: Buffer; json?: Record<string, unknown> };

class FakeFluxSocket extends EventEmitter {
  url: string;
  headers: Record<string, string>;
  sent: SentFrame[] = [];
  terminated = false;
  maxConcurrentSends = 0;
  private concurrentSends = 0;
  private sendCount = 0;
  private readonly script: (socket: FakeFluxSocket) => void;
  private readonly failSendAt?: number;
  private readonly closeOnFirstBinary: boolean;

  constructor(
    url: string,
    headers: Record<string, string>,
    script: (socket: FakeFluxSocket) => void,
    options: { closeOnFirstBinary?: boolean; failSendAt?: number } = {},
  ) {
    super();
    this.url = url;
    this.headers = headers;
    this.script = script;
    this.failSendAt = options.failSendAt;
    this.closeOnFirstBinary = options.closeOnFirstBinary === true;
    queueMicrotask(() => this.emit("open"));
  }

  send(data: Buffer | string, callback?: (error?: Error) => void) {
    this.sendCount += 1;
    this.concurrentSends += 1;
    this.maxConcurrentSends = Math.max(this.maxConcurrentSends, this.concurrentSends);
    const sendError =
      this.sendCount === this.failSendAt ? new Error("fake send failed") : undefined;
    const finishSend = () => {
      this.concurrentSends -= 1;
      callback?.(sendError);
    };
    if (sendError) {
      queueMicrotask(finishSend);
      return;
    }
    if (typeof data === "string") {
      const json = JSON.parse(data) as Record<string, unknown>;
      this.sent.push({ json });
      if (json.type === "CloseStream") {
        queueMicrotask(() => {
          finishSend();
          queueMicrotask(() => this.script(this));
        });
      } else {
        queueMicrotask(finishSend);
      }
      return;
    }
    this.sent.push({ binary: Buffer.from(data) });
    if (this.closeOnFirstBinary && this.sent.filter((frame) => frame.binary).length === 1) {
      this.serverClose(1000, "closed before flush");
    }
    queueMicrotask(finishSend);
  }

  serverSend(event: Record<string, unknown>) {
    this.emit("message", Buffer.from(JSON.stringify(event)));
  }

  serverSendRaw(payload: string) {
    this.emit("message", Buffer.from(payload));
  }

  serverClose(code = 1000, reason = "") {
    this.emit("close", code, Buffer.from(reason));
  }

  terminate() {
    this.terminated = true;
    this.serverClose(1006, "terminated");
  }
}

function makeFactory(
  script: (socket: FakeFluxSocket) => void,
  options: { closeOnFirstBinary?: boolean; failSendAt?: number } = {},
) {
  const sockets: FakeFluxSocket[] = [];
  const createSocket = (url: string, headers: Record<string, string>) => {
    const socket = new FakeFluxSocket(url, headers, script, options);
    sockets.push(socket);
    return socket as never;
  };
  return { createSocket, sockets };
}

function getOnlySocket(sockets: FakeFluxSocket[]) {
  expect(sockets).toHaveLength(1);
  const socket = sockets.at(0);
  if (!socket) {
    throw new Error("expected one fake Flux socket");
  }
  return socket;
}

const passthroughPcm = async (buffer: Buffer) => buffer;

async function captureFluxUrl(params: {
  baseUrl?: string;
  model: string;
  query?: Record<string, string | number | boolean>;
}): Promise<URL> {
  const { createSocket, sockets } = makeFactory((socket) => {
    socket.serverSend({ type: "TurnInfo", event: "EndOfTurn", transcript: "ok" });
    socket.serverClose();
  });
  await transcribeDeepgramFluxAudio({
    buffer: Buffer.alloc(10, 1),
    fileName: "note.ogg",
    apiKey: "dg-key",
    timeoutMs: 5000,
    createSocket,
    decodePcm: passthroughPcm,
    ...params,
  });
  return new URL(getOnlySocket(sockets).url);
}

describe("isDeepgramFluxModel", () => {
  it("matches flux model ids only", () => {
    expect(isDeepgramFluxModel("flux-general-multi")).toBe(true);
    expect(isDeepgramFluxModel(" Flux-General-En ")).toBe(true);
    expect(isDeepgramFluxModel("flux")).toBe(true);
    expect(isDeepgramFluxModel("nova-3")).toBe(false);
    expect(isDeepgramFluxModel("reflux-1")).toBe(false);
    expect(isDeepgramFluxModel(undefined)).toBe(false);
  });
});

describe("buildDeepgramFluxWsUrl", () => {
  it("rewrites the default v1 REST base to the v2 websocket endpoint", async () => {
    const url = await captureFluxUrl({ model: "flux-general-multi" });
    expect(url.protocol).toBe("wss:");
    expect(url.host).toBe("api.deepgram.com");
    expect(url.pathname).toBe("/v2/listen");
    expect(url.searchParams.get("model")).toBe("flux-general-multi");
    expect(url.searchParams.get("encoding")).toBe("linear16");
    expect(url.searchParams.get("sample_rate")).toBe("16000");
  });

  it("appends /v2 to a bare custom host and keeps ws schemes", async () => {
    expect(
      (await captureFluxUrl({ baseUrl: "http://dg.internal:8080", model: "flux-general-en" })).href,
    ).toContain("ws://dg.internal:8080/v2/listen?");
    expect(
      (await captureFluxUrl({ baseUrl: "wss://dg.internal/v2", model: "flux-general-en" })).href,
    ).toContain("wss://dg.internal/v2/listen?");
  });

  it("forwards only flux-supported query params", async () => {
    const url = await captureFluxUrl({
      model: "flux-general-multi",
      query: {
        eot_threshold: 0.7,
        language_hint: "en",
        redact: "numbers",
        smart_format: true,
        detect_language: true,
        punctuate: true,
        tag: "openclaw",
      },
    });
    expect(url.searchParams.get("eot_threshold")).toBe("0.7");
    expect(url.searchParams.get("language_hint")).toBe("en");
    expect(url.searchParams.get("redact")).toBe("numbers");
    expect(url.searchParams.get("tag")).toBe("openclaw");
    expect(url.searchParams.has("smart_format")).toBe(false);
    expect(url.searchParams.has("detect_language")).toBe(false);
    expect(url.searchParams.has("punctuate")).toBe(false);
  });

  it("rejects unsupported schemes", async () => {
    await expect(
      transcribeDeepgramFluxAudio({
        buffer: Buffer.alloc(10, 1),
        fileName: "note.ogg",
        apiKey: "dg-key",
        baseUrl: "ftp://api.deepgram.com",
        model: "flux-general-en",
        timeoutMs: 5000,
        decodePcm: passthroughPcm,
      }),
    ).rejects.toThrow(/unsupported scheme/);
  });
});

describe("transcribeDeepgramFluxAudio", () => {
  it("streams audio, joins finalized turns, and returns the transcript", async () => {
    const { createSocket, sockets } = makeFactory((socket) => {
      socket.serverSend({ type: "TurnInfo", event: "Update", transcript: "life moves" });
      socket.serverSend({
        type: "TurnInfo",
        event: "EndOfTurn",
        transcript: "life moves pretty fast.",
      });
      socket.serverSend({ type: "TurnInfo", event: "EndOfTurn", transcript: "you could miss it." });
      socket.serverClose();
    });

    const result = await transcribeDeepgramFluxAudio({
      buffer: Buffer.alloc(20_000, 1),
      fileName: "note.ogg",
      apiKey: "dg-key",
      model: "flux-general-multi",
      timeoutMs: 5000,
      createSocket,
      decodePcm: passthroughPcm,
    });

    expect(result.text).toBe("life moves pretty fast. you could miss it.");
    expect(result.model).toBe("flux-general-multi");
    const socket = getOnlySocket(sockets);
    expect(socket.headers.authorization).toBe("Token dg-key");
    const binaryBytes = socket.sent
      .filter((frame) => frame.binary)
      .reduce((total, frame) => total + (frame.binary?.byteLength ?? 0), 0);
    expect(binaryBytes).toBe(20_000);
    expect(socket.sent.at(-1)?.json).toEqual({ type: "CloseStream" });
    expect(socket.maxConcurrentSends).toBe(1);
  });

  it("treats a code-1005 close after the flush as success", async () => {
    // Observed live: Deepgram ends a flushed Flux session without a close code.
    const { createSocket } = makeFactory((socket) => {
      socket.serverSend({ type: "TurnInfo", event: "EndOfTurn", transcript: "flushed fine." });
      socket.serverClose(1005);
    });

    const result = await transcribeDeepgramFluxAudio({
      buffer: Buffer.alloc(10, 1),
      fileName: "note.ogg",
      apiKey: "dg-key",
      model: "flux-general-multi",
      timeoutMs: 5000,
      createSocket,
      decodePcm: passthroughPcm,
    });
    expect(result.text).toBe("flushed fine.");
  });

  it("falls back to the last partial transcript when no turn finalizes", async () => {
    const { createSocket } = makeFactory((socket) => {
      socket.serverSend({ type: "TurnInfo", event: "Update", transcript: "partial only" });
      socket.serverClose();
    });

    const result = await transcribeDeepgramFluxAudio({
      buffer: Buffer.alloc(10, 1),
      fileName: "note.ogg",
      apiKey: "dg-key",
      model: "flux-general-multi",
      timeoutMs: 5000,
      createSocket,
      decodePcm: passthroughPcm,
    });
    expect(result.text).toBe("partial only");
  });

  it("respects lowercase authorization header overrides", async () => {
    const { createSocket, sockets } = makeFactory((socket) => {
      socket.serverSend({ type: "TurnInfo", event: "EndOfTurn", transcript: "ok" });
      socket.serverClose();
    });

    await transcribeDeepgramFluxAudio({
      buffer: Buffer.alloc(10, 1),
      fileName: "note.ogg",
      apiKey: "dg-key",
      model: "flux-general-en",
      timeoutMs: 5000,
      headers: { Authorization: "Token override" },
      createSocket,
      decodePcm: passthroughPcm,
    });
    expect(getOnlySocket(sockets).headers.authorization).toBe("Token override");
  });

  it("rejects on a Deepgram error event", async () => {
    const { createSocket } = makeFactory((socket) => {
      socket.serverSend({ type: "Error", description: "bad model" });
    });

    await expect(
      transcribeDeepgramFluxAudio({
        buffer: Buffer.alloc(10, 1),
        fileName: "note.ogg",
        apiKey: "dg-key",
        model: "flux-general-multi",
        timeoutMs: 5000,
        createSocket,
        decodePcm: passthroughPcm,
      }),
    ).rejects.toThrow(/bad model/);
  });

  it("rejects when the socket closes with no transcript", async () => {
    const { createSocket } = makeFactory((socket) => {
      socket.serverClose();
    });

    await expect(
      transcribeDeepgramFluxAudio({
        buffer: Buffer.alloc(10, 1),
        fileName: "note.ogg",
        apiKey: "dg-key",
        model: "flux-general-multi",
        timeoutMs: 5000,
        createSocket,
        decodePcm: passthroughPcm,
      }),
    ).rejects.toThrow(/missing transcript/);
  });

  it("rejects on timeout", async () => {
    const { createSocket } = makeFactory(() => {
      // Never respond.
    });

    await expect(
      transcribeDeepgramFluxAudio({
        buffer: Buffer.alloc(10, 1),
        fileName: "note.ogg",
        apiKey: "dg-key",
        model: "flux-general-multi",
        timeoutMs: 10,
        createSocket,
        decodePcm: passthroughPcm,
      }),
    ).rejects.toThrow(/timeout/);
  });

  it("rejects an abnormal close even when partial text arrived", async () => {
    const { createSocket, sockets } = makeFactory((socket) => {
      socket.serverSend({ type: "TurnInfo", event: "Update", transcript: "truncated" });
      socket.serverClose(1006, "connection reset");
    });

    await expect(
      transcribeDeepgramFluxAudio({
        buffer: Buffer.alloc(10, 1),
        fileName: "note.ogg",
        apiKey: "dg-key",
        model: "flux-general-multi",
        timeoutMs: 5000,
        createSocket,
        decodePcm: passthroughPcm,
      }),
    ).rejects.toThrow(/closed abnormally.*1006.*connection reset/);
    expect(getOnlySocket(sockets).terminated).toBe(true);
  });

  it("rejects when the socket closes before CloseStream is sent", async () => {
    const { createSocket } = makeFactory(() => undefined, { closeOnFirstBinary: true });

    await expect(
      transcribeDeepgramFluxAudio({
        buffer: Buffer.alloc(10, 1),
        fileName: "note.ogg",
        apiKey: "dg-key",
        model: "flux-general-multi",
        timeoutMs: 5000,
        createSocket,
        decodePcm: passthroughPcm,
      }),
    ).rejects.toThrow(/closed before CloseStream/);
  });

  it("rejects on a socket error and terminates the socket", async () => {
    const { createSocket, sockets } = makeFactory((socket) => {
      socket.emit("error", new Error("network broke"));
    });

    await expect(
      transcribeDeepgramFluxAudio({
        buffer: Buffer.alloc(10, 1),
        fileName: "note.ogg",
        apiKey: "dg-key",
        model: "flux-general-multi",
        timeoutMs: 5000,
        createSocket,
        decodePcm: passthroughPcm,
      }),
    ).rejects.toThrow(/network broke/);
    expect(getOnlySocket(sockets).terminated).toBe(true);
  });

  it("rejects a pre-aborted request without sending audio", async () => {
    const controller = new AbortController();
    controller.abort();
    const { createSocket, sockets } = makeFactory(() => undefined);

    await expect(
      transcribeDeepgramFluxAudio({
        buffer: Buffer.alloc(10, 1),
        fileName: "note.ogg",
        apiKey: "dg-key",
        model: "flux-general-multi",
        timeoutMs: 5000,
        signal: controller.signal,
        createSocket,
        decodePcm: passthroughPcm,
      }),
    ).rejects.toThrow(/aborted/);
    expect(sockets).toHaveLength(0);
  });

  it("settles on a send callback failure", async () => {
    const { createSocket, sockets } = makeFactory(() => undefined, { failSendAt: 1 });

    await expect(
      transcribeDeepgramFluxAudio({
        buffer: Buffer.alloc(10, 1),
        fileName: "note.ogg",
        apiKey: "dg-key",
        model: "flux-general-multi",
        timeoutMs: 5000,
        createSocket,
        decodePcm: passthroughPcm,
      }),
    ).rejects.toThrow(/fake send failed/);
    expect(getOnlySocket(sockets).terminated).toBe(true);
  });

  it("rejects malformed server JSON", async () => {
    const { createSocket, sockets } = makeFactory((socket) => {
      socket.serverSendRaw("{ nope");
    });

    await expect(
      transcribeDeepgramFluxAudio({
        buffer: Buffer.alloc(10, 1),
        fileName: "note.ogg",
        apiKey: "dg-key",
        model: "flux-general-multi",
        timeoutMs: 5000,
        createSocket,
        decodePcm: passthroughPcm,
      }),
    ).rejects.toThrow(/malformed JSON/);
    expect(getOnlySocket(sockets).terminated).toBe(true);
  });

  it("includes decoding in the overall timeout", async () => {
    const { createSocket, sockets } = makeFactory(() => undefined);

    await expect(
      transcribeDeepgramFluxAudio({
        buffer: Buffer.alloc(10, 1),
        fileName: "note.ogg",
        apiKey: "dg-key",
        model: "flux-general-multi",
        timeoutMs: 10,
        createSocket,
        decodePcm: async () => {
          await new Promise<void>((resolve) => {
            setTimeout(resolve, 50);
          });
          return Buffer.alloc(10, 1);
        },
      }),
    ).rejects.toThrow(/timeout/);
    expect(sockets).toHaveLength(0);
  });

  it("rejects when the decoded audio is empty", async () => {
    await expect(
      transcribeDeepgramFluxAudio({
        buffer: Buffer.alloc(0),
        fileName: "note.ogg",
        apiKey: "dg-key",
        model: "flux-general-multi",
        timeoutMs: 5000,
        decodePcm: async () => Buffer.alloc(0),
      }),
    ).rejects.toThrow(/decoded audio is empty/);
  });
});

describe("Deepgram Flux decode phase", () => {
  it("kills an in-flight ffmpeg decode when aborted", async () => {
    const controller = new AbortController();
    const { createSocket, sockets } = makeFactory(() => undefined);
    const transcription = transcribeDeepgramFluxAudio({
      buffer: Buffer.from("not audio"),
      fileName: "note.ogg",
      apiKey: "dg-key",
      model: "flux-general-multi",
      signal: controller.signal,
      timeoutMs: 5000,
      createSocket,
    });
    controller.abort();

    await expect(transcription).rejects.toThrow(/aborted/);
    expect(sockets).toHaveLength(0);
  });
});

describe("transcribeDeepgramAudio flux routing", () => {
  it("routes flux models to the websocket path instead of REST", async () => {
    const { createSocket, sockets } = makeFactory((socket) => {
      socket.serverSend({ type: "TurnInfo", event: "EndOfTurn", transcript: "routed" });
      socket.serverClose();
    });

    const result = await transcribeDeepgramAudio({
      buffer: Buffer.alloc(10, 1),
      fileName: "note.ogg",
      apiKey: "dg-key",
      model: "flux-general-multi",
      timeoutMs: 5000,
      fetchFn: (() => {
        throw new Error("REST fetch must not be used for flux models");
      }) as unknown as typeof fetch,
      createSocket,
      decodePcm: passthroughPcm,
    } as Parameters<typeof transcribeDeepgramAudio>[0]);

    expect(result.text).toBe("routed");
    expect(sockets).toHaveLength(1);
    expect(getOnlySocket(sockets).url).toContain("/v2/listen");
  });
});
