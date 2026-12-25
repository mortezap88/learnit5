import type http from "http";
import { GoogleGenAI, Modality, type LiveServerMessage, type Session } from "@google/genai";
import { WebSocket, WebSocketServer } from "ws";

export const LIVE_STT_MODEL = "gemini-transcribe-live-1";
export const LIVE_STT_WS_PATH = "/api/stt/live";
const MAX_WS_PAYLOAD_BYTES = 256 * 1024;
const MAX_AUDIO_BASE64_CHARS = 128 * 1024;
const WS_PING_INTERVAL_MS = 20 * 1000;
const MAX_BUFFERED_AUDIO_CHUNKS = 24;
const INITIAL_RECONNECT_DELAY_MS = 150;
const MAX_RECONNECT_DELAY_MS = 2000;
const FATAL_ERROR_BACKOFF_RESET_MS = 5000;

let cachedLiveAi: GoogleGenAI | null = null;
let cachedApiKey: string | null = null;

function getLiveAiClient(readApiKey: () => string | undefined): GoogleGenAI | null {
  const apiKey = readApiKey();
  if (!apiKey) return null;
  if (!cachedLiveAi || cachedApiKey !== apiKey) {
    // Live API (BidiGenerateContent) requires v1beta on @google/genai >= 3.0.0.
    cachedLiveAi = new GoogleGenAI({
      apiKey,
      apiVersion: "v1beta",
      httpOptions: {
        headers: {
          "User-Agent": "aistudio-build",
        },
      },
    });
    cachedApiKey = apiKey;
  }
  return cachedLiveAi;
}

function sendJson(ws: WebSocket, payload: Record<string, unknown>): void {
  if (ws.readyState === WebSocket.OPEN) {
    ws.send(JSON.stringify(payload));
  }
}

function isFatalLiveSttError(err: unknown): boolean {
  const raw =
    err instanceof Error
      ? err.message
      : err && typeof err === "object" && "message" in err && typeof (err as { message?: unknown }).message === "string"
        ? (err as { message: string }).message
        : String(err);
  return /API_KEY_INVALID|invalid.*api key|PERMISSION_DENIED|NOT_FOUND|\b401\b|\b403\b|\b404\b/i.test(raw);
}

function formatLiveSttError(err: unknown): string {
  const raw =
    err instanceof Error
      ? err.message
      : err && typeof err === "object" && "message" in err && typeof (err as { message?: unknown }).message === "string"
        ? (err as { message: string }).message
        : String(err);
  if (/API_KEY_INVALID|invalid.*api key|401/i.test(raw)) {
    return "Gemini API key is invalid or missing.";
  }
  if (/PERMISSION_DENIED|403/i.test(raw)) {
    return "Permission denied by the Gemini Live transcription service.";
  }
  if (/RESOURCE_EXHAUSTED|quota|429/i.test(raw)) {
    return "Transcription rate limit reached. Wait a moment and try again.";
  }
  if (/NOT_FOUND|404/i.test(raw)) {
    return `Live transcription model "${LIVE_STT_MODEL}" is unavailable.`;
  }
  return raw || "Live transcription connection failed.";
}

/**
 * Attaches the /api/stt/live WebSocket bridge to an HTTP server.
 * Streams browser 16 kHz PCM audio into Gemini Transcribe Live 1 and
 * transparently rotates/reconnects upstream sessions whenever Gemini closes
 * or sends goAway, so recording stays on until the user explicitly stops.
 */
export function attachLiveSttWebSocketServer(
  server: http.Server,
  readApiKey: () => string | undefined,
): WebSocketServer {
  const wss = new WebSocketServer({
    noServer: true,
    maxPayload: MAX_WS_PAYLOAD_BYTES,
  });

  server.on("upgrade", (req, socket, head) => {
    let pathname = "";
    try {
      const host = req.headers.host ?? "localhost";
      pathname = new URL(req.url ?? "/", `http://${host}`).pathname;
    } catch {
      return;
    }

    if (pathname !== LIVE_STT_WS_PATH) {
      return;
    }

    wss.handleUpgrade(req, socket, head, (ws) => {
      wss.emit("connection", ws, req);
    });
  });

  wss.on("connection", (clientWs) => {
    const liveAi = getLiveAiClient(readApiKey);
    if (!liveAi) {
      sendJson(clientWs, {
        type: "error",
        fatal: true,
        error: "Gemini API key is not configured on the server.",
      });
      clientWs.close();
      return;
    }

    let closed = false;
    let session: Session | null = null;
    let sessionReady = false;
    let hasSentClientReady = false;
    let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
    let backoffResetTimer: ReturnType<typeof setTimeout> | null = null;
    let reconnectDelayMs = INITIAL_RECONNECT_DELAY_MS;
    let sessionEpoch = 0;
    const pendingAudioChunks: string[] = [];

    // Keep the browser WebSocket alive across proxies during quiet pauses.
    const pingTimer = setInterval(() => {
      if (closed || clientWs.readyState !== WebSocket.OPEN) return;
      try {
        clientWs.ping();
      } catch {
        // ignore
      }
    }, WS_PING_INTERVAL_MS);

    const clearReconnectTimers = () => {
      if (reconnectTimer) {
        clearTimeout(reconnectTimer);
        reconnectTimer = null;
      }
      if (backoffResetTimer) {
        clearTimeout(backoffResetTimer);
        backoffResetTimer = null;
      }
    };

    const closeUpstreamSession = (target: Session | null, sendEnd: boolean) => {
      if (!target) return;
      if (sendEnd) {
        try {
          target.sendRealtimeInput({ audioStreamEnd: true });
        } catch {
          // ignore if socket already closing
        }
      }
      try {
        target.close();
      } catch {
        // ignore
      }
    };

    const teardown = (sendClosedEvent: boolean) => {
      if (closed) return;
      closed = true;
      sessionEpoch += 1;
      clearInterval(pingTimer);
      clearReconnectTimers();
      pendingAudioChunks.length = 0;

      const activeSession = session;
      session = null;
      sessionReady = false;
      closeUpstreamSession(activeSession, true);

      if (sendClosedEvent) {
        sendJson(clientWs, { type: "closed" });
      }
      if (
        clientWs.readyState === WebSocket.OPEN ||
        clientWs.readyState === WebSocket.CONNECTING
      ) {
        try {
          clientWs.close();
        } catch {
          // ignore
        }
      }
    };

    const flushPendingAudio = (active: Session) => {
      while (pendingAudioChunks.length > 0 && !closed && session === active && sessionReady) {
        const audioData = pendingAudioChunks.shift()!;
        try {
          active.sendRealtimeInput({
            audio: {
              data: audioData,
              mimeType: "audio/pcm;rate=16000",
            },
          });
        } catch {
          pendingAudioChunks.unshift(audioData);
          scheduleUpstreamReconnect("send_failed");
          return;
        }
      }
    };

    const scheduleUpstreamReconnect = (reason: string) => {
      if (closed || reconnectTimer) return;
      const oldSession = session;
      session = null;
      sessionReady = false;
      sessionEpoch += 1;
      closeUpstreamSession(oldSession, false);

      // Ask the client to commit any in-flight interim words before rotating upstream.
      sendJson(clientWs, { type: "flush_interim" });

      const delay = reconnectDelayMs;
      reconnectDelayMs = Math.min(MAX_RECONNECT_DELAY_MS, reconnectDelayMs * 2);
      if (reason !== "go_away") {
        console.warn(`[stt-live] Reconnecting upstream Gemini Live session in ${delay}ms (${reason})`);
      }
      reconnectTimer = setTimeout(() => {
        reconnectTimer = null;
        if (!closed) {
          connectUpstream();
        }
      }, delay);
    };

    const connectUpstream = () => {
      if (closed) return;
      const myEpoch = ++sessionEpoch;
      sessionReady = false;
      let opened = false;

      const connectPromise = liveAi.live.connect({
        model: LIVE_STT_MODEL,
        config: {
          responseModalities: [Modality.TEXT],
          inputAudioTranscription: {
            languageCodes: ["fa-IR", "en-US"],
          },
        },
        callbacks: {
          onopen: () => {
            if (closed || myEpoch !== sessionEpoch) return;
            opened = true;
            if (!hasSentClientReady) {
              hasSentClientReady = true;
              sendJson(clientWs, { type: "ready" });
            }
            if (backoffResetTimer) clearTimeout(backoffResetTimer);
            backoffResetTimer = setTimeout(() => {
              reconnectDelayMs = INITIAL_RECONNECT_DELAY_MS;
            }, FATAL_ERROR_BACKOFF_RESET_MS);
          },
          onmessage: (message: LiveServerMessage) => {
            if (closed || myEpoch !== sessionEpoch) return;
            if (message.goAway) {
              scheduleUpstreamReconnect("go_away");
              return;
            }
            const content = message.serverContent;
            if (content?.interimInputTranscription?.text) {
              sendJson(clientWs, {
                type: "interim",
                text: content.interimInputTranscription.text,
              });
            }
            if (content?.inputTranscription?.text) {
              sendJson(clientWs, {
                type: "final",
                text: content.inputTranscription.text,
              });
            }
          },
          onerror: (err) => {
            if (closed || myEpoch !== sessionEpoch) return;
            console.error("[stt-live] Gemini Live error:", err);
            if (isFatalLiveSttError(err)) {
              sendJson(clientWs, {
                type: "error",
                fatal: true,
                error: formatLiveSttError(err),
              });
              teardown(false);
              return;
            }
            scheduleUpstreamReconnect("upstream_error");
          },
          onclose: () => {
            if (closed || myEpoch !== sessionEpoch) return;
            scheduleUpstreamReconnect(opened ? "upstream_closed" : "open_closed");
          },
        },
      });

      connectPromise
        .then((connected) => {
          if (closed || myEpoch !== sessionEpoch) {
            closeUpstreamSession(connected, false);
            return;
          }
          session = connected;
          sessionReady = true;
          flushPendingAudio(connected);
        })
        .catch((err) => {
          if (closed || myEpoch !== sessionEpoch) return;
          console.error("[stt-live] Failed to connect:", err);
          if (isFatalLiveSttError(err)) {
            sendJson(clientWs, {
              type: "error",
              fatal: true,
              error: formatLiveSttError(err),
            });
            teardown(false);
            return;
          }
          scheduleUpstreamReconnect("connect_failed");
        });
    };

    connectUpstream();

    clientWs.on("message", (raw) => {
      if (closed) return;
      let parsed: { type?: string; audio?: unknown };
      try {
        parsed = JSON.parse(raw.toString()) as { type?: string; audio?: unknown };
      } catch {
        return;
      }

      if (parsed.type === "stop") {
        teardown(true);
        return;
      }

      if (parsed.type === "audio" && typeof parsed.audio === "string") {
        if (parsed.audio.length === 0 || parsed.audio.length > MAX_AUDIO_BASE64_CHARS) {
          return;
        }
        const audioData = parsed.audio;
        if (session && sessionReady) {
          try {
            session.sendRealtimeInput({
              audio: {
                data: audioData,
                mimeType: "audio/pcm;rate=16000",
              },
            });
          } catch {
            if (pendingAudioChunks.length >= MAX_BUFFERED_AUDIO_CHUNKS) {
              pendingAudioChunks.shift();
            }
            pendingAudioChunks.push(audioData);
            scheduleUpstreamReconnect("send_threw");
          }
        } else {
          if (pendingAudioChunks.length >= MAX_BUFFERED_AUDIO_CHUNKS) {
            pendingAudioChunks.shift();
          }
          pendingAudioChunks.push(audioData);
        }
      }
    });

    clientWs.on("close", () => {
      teardown(false);
    });

    clientWs.on("error", () => {
      teardown(false);
    });
  });

  return wss;
}
