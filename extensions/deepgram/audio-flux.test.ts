// Deepgram tests cover Flux WebSocket audio transcription behavior.
import { EventEmitter } from "node:events";
import { describe, expect, it } from "vitest";
import {
  buildDeepgramFluxWsUrl,
  isDeepgramFluxModel,
  transcribeDeepgramFluxAudio,
} from "./audio-flux.js";
import { transcribeDeepgramAudio } from "./audio.js";

type SentFrame = { binary?: Buffer; json?: Record<string, unknown> };

class FakeFluxSocket extends EventEmitter {
  url: string;
  headers: Record<string, string>;
  sent: SentFrame[] = [];
  terminated = false;
  private readonly script: (socket: FakeFluxSocket) => void;

  constructor(
    url: string,
    headers: Record<string, string>,
    script: (socket: FakeFluxSocket) => void,
  ) {
    super();
    this.url = url;
    this.headers = headers;
    this.script = script;
    queueMicrotask(() => this.emit("open"));
  }

  send(data: Buffer | string) {
    if (typeof data === "string") {
      const json = JSON.parse(data) as Record<string, unknown>;
      this.sent.push({ json });
      if (json.type === "CloseStream") {
        queueMicrotask(() => this.script(this));
      }
      return;
    }
    this.sent.push({ binary: Buffer.from(data) });
  }

  serverSend(event: Record<string, unknown>) {
    this.emit("message", Buffer.from(JSON.stringify(event)));
  }

  terminate() {
    this.terminated = true;
    this.emit("close");
  }
}

function makeFactory(script: (socket: FakeFluxSocket) => void) {
  const sockets: FakeFluxSocket[] = [];
  const createSocket = (url: string, headers: Record<string, string>) => {
    const socket = new FakeFluxSocket(url, headers, script);
    sockets.push(socket);
    // The factory type expects a ws WebSocket; the fake implements the used surface.
    return socket as never;
  };
  return { createSocket, sockets };
}

const passthroughPcm = async (buffer: Buffer) => buffer;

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
  it("rewrites the default v1 REST base to the v2 websocket endpoint", () => {
    const url = new URL(buildDeepgramFluxWsUrl({ model: "flux-general-multi" }));
    expect(url.protocol).toBe("wss:");
    expect(url.host).toBe("api.deepgram.com");
    expect(url.pathname).toBe("/v2/listen");
    expect(url.searchParams.get("model")).toBe("flux-general-multi");
    expect(url.searchParams.get("encoding")).toBe("linear16");
    expect(url.searchParams.get("sample_rate")).toBe("16000");
  });

  it("appends /v2 to a bare custom host and keeps ws schemes", () => {
    expect(
      buildDeepgramFluxWsUrl({ baseUrl: "http://dg.internal:8080", model: "flux-general-en" }),
    ).toContain("ws://dg.internal:8080/v2/listen?");
    expect(
      buildDeepgramFluxWsUrl({ baseUrl: "wss://dg.internal/v2", model: "flux-general-en" }),
    ).toContain("wss://dg.internal/v2/listen?");
  });

  it("forwards only flux-supported query params", () => {
    const url = new URL(
      buildDeepgramFluxWsUrl({
        model: "flux-general-multi",
        query: {
          eot_threshold: 0.7,
          smart_format: true,
          detect_language: true,
          punctuate: true,
          tag: "openclaw",
        },
      }),
    );
    expect(url.searchParams.get("eot_threshold")).toBe("0.7");
    expect(url.searchParams.get("tag")).toBe("openclaw");
    expect(url.searchParams.has("smart_format")).toBe(false);
    expect(url.searchParams.has("detect_language")).toBe(false);
    expect(url.searchParams.has("punctuate")).toBe(false);
  });

  it("rejects unsupported schemes", () => {
    expect(() =>
      buildDeepgramFluxWsUrl({ baseUrl: "ftp://api.deepgram.com", model: "flux-general-en" }),
    ).toThrow(/unsupported scheme/);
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
      socket.emit("close");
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
    const socket = sockets[0];
    expect(socket.headers.authorization).toBe("Token dg-key");
    const binaryBytes = socket.sent
      .filter((frame) => frame.binary)
      .reduce((total, frame) => total + (frame.binary?.byteLength ?? 0), 0);
    expect(binaryBytes).toBe(20_000);
    expect(socket.sent.at(-1)?.json).toEqual({ type: "CloseStream" });
  });

  it("falls back to the last partial transcript when no turn finalizes", async () => {
    const { createSocket } = makeFactory((socket) => {
      socket.serverSend({ type: "TurnInfo", event: "Update", transcript: "partial only" });
      socket.emit("close");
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
      socket.emit("close");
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
    expect(sockets[0].headers.authorization).toBe("Token override");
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
      socket.emit("close");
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

describe("transcribeDeepgramAudio flux routing", () => {
  it("routes flux models to the websocket path instead of REST", async () => {
    const { createSocket, sockets } = makeFactory((socket) => {
      socket.serverSend({ type: "TurnInfo", event: "EndOfTurn", transcript: "routed" });
      socket.emit("close");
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
    expect(sockets[0].url).toContain("/v2/listen");
  });
});
