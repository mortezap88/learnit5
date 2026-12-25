import { useCallback, useEffect, useRef, useState } from 'react';
import {
  NEAR_FIELD_HIGHPASS_HZ,
  NEAR_FIELD_SETTINGS_EVENT,
  TARGET_SAMPLE_RATE,
  bytesToBase64,
  createNearFieldGate,
  downsampleFloat32,
  float32ToPcm16Bytes,
  readNearFieldSettings,
  type NearFieldSettings,
} from '../utils/stt';

export type LiveSttStatus = 'idle' | 'connecting' | 'listening' | 'error';

export interface UseLiveTranscriptionOptions {
  /** Called right when a live session starts so the caller can snapshot current text. */
  onSessionStart?: () => void;
  /** Called whenever finalized and/or interim speech updates during the session. */
  onTranscriptUpdate?: (committed: string, interim: string) => void;
  /** Called when the server or microphone reports an error. */
  onError?: (message: string) => void;
}

interface ServerSttMessage {
  type?: 'ready' | 'interim' | 'final' | 'flush_interim' | 'error' | 'closed';
  text?: string;
  error?: string;
  fatal?: boolean;
}

const MAX_CLIENT_AUDIO_BUFFER = 24;
const INITIAL_WS_RETRY_MS = 200;
const MAX_WS_RETRY_MS = 2000;

function getSttWebSocketUrl(): string {
  const protocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
  return `${protocol}//${window.location.host}/api/stt/live`;
}

function mapMicError(err: unknown): string {
  if (err && typeof err === 'object' && 'name' in err) {
    const name = String((err as { name?: unknown }).name);
    if (name === 'NotAllowedError' || name === 'PermissionDeniedError') {
      return 'Microphone access denied. Allow microphone permission in your browser settings and refresh the preview.';
    }
    if (name === 'NotFoundError' || name === 'DevicesNotFoundError') {
      return 'No microphone found.';
    }
    if (name === 'NotReadableError') {
      return 'Microphone is busy in another app.';
    }
  }
  return err instanceof Error ? err.message : 'Unable to start microphone.';
}

/**
 * Streams 16 kHz mono 16-bit PCM microphone audio over WebSocket to /api/stt/live,
 * which bridges to Gemini Transcribe Live 1 on the server.
 * Stays continuously active across upstream rotations and transient disconnects
 * until the user explicitly stops recording.
 */
export function useLiveTranscription(options: UseLiveTranscriptionOptions = {}) {
  const [status, setStatus] = useState<LiveSttStatus>('idle');
  const [error, setError] = useState<string | null>(null);
  const [interimText, setInterimText] = useState('');

  const onSessionStartRef = useRef(options.onSessionStart);
  const onTranscriptUpdateRef = useRef(options.onTranscriptUpdate);
  const onErrorRef = useRef(options.onError);
  onSessionStartRef.current = options.onSessionStart;
  onTranscriptUpdateRef.current = options.onTranscriptUpdate;
  onErrorRef.current = options.onError;

  const wsRef = useRef<WebSocket | null>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const audioCtxRef = useRef<AudioContext | null>(null);
  const sourceRef = useRef<MediaStreamAudioSourceNode | null>(null);
  const filterRef = useRef<BiquadFilterNode | null>(null);
  const processorRef = useRef<ScriptProcessorNode | null>(null);
  const gateRef = useRef(createNearFieldGate(readNearFieldSettings()));
  const activeRef = useRef(false);
  const wantRecordingRef = useRef(false);
  const wsReadyRef = useRef(false);
  const audioStartedRef = useRef(false);
  const retryTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const retryDelayRef = useRef(INITIAL_WS_RETRY_MS);
  const pendingAudioRef = useRef<string[]>([]);
  const committedRef = useRef('');
  const interimRef = useRef('');

  const promoteInterimToCommitted = useCallback(() => {
    const pending = interimRef.current.trim();
    if (!pending) return;
    committedRef.current = committedRef.current
      ? `${committedRef.current} ${pending}`
      : pending;
    interimRef.current = '';
    setInterimText('');
    onTranscriptUpdateRef.current?.(committedRef.current, '');
  }, []);

  const clearRetryTimer = useCallback(() => {
    if (retryTimerRef.current) {
      clearTimeout(retryTimerRef.current);
      retryTimerRef.current = null;
    }
  }, []);

  const cleanupMedia = useCallback(() => {
    activeRef.current = false;
    wantRecordingRef.current = false;
    wsReadyRef.current = false;
    audioStartedRef.current = false;
    clearRetryTimer();
    pendingAudioRef.current = [];

    const processor = processorRef.current;
    processorRef.current = null;
    if (processor) {
      processor.onaudioprocess = null;
      try {
        processor.disconnect();
      } catch {
        // ignore
      }
    }

    const filter = filterRef.current;
    filterRef.current = null;
    if (filter) {
      try {
        filter.disconnect();
      } catch {
        // ignore
      }
    }

    const source = sourceRef.current;
    sourceRef.current = null;
    if (source) {
      try {
        source.disconnect();
      } catch {
        // ignore
      }
    }

    const stream = streamRef.current;
    streamRef.current = null;
    if (stream) {
      for (const track of stream.getTracks()) {
        try {
          track.stop();
        } catch {
          // ignore
        }
      }
    }

    const audioCtx = audioCtxRef.current;
    audioCtxRef.current = null;
    if (audioCtx && audioCtx.state !== 'closed') {
      audioCtx.onstatechange = null;
      void audioCtx.close().catch(() => {});
    }
  }, [clearRetryTimer]);

  const stop = useCallback(() => {
    wantRecordingRef.current = false;
    const ws = wsRef.current;
    wsRef.current = null;
    cleanupMedia();

    if (ws) {
      try {
        if (ws.readyState === WebSocket.OPEN) {
          ws.send(JSON.stringify({ type: 'stop' }));
        }
        ws.close();
      } catch {
        // ignore
      }
    }

    interimRef.current = '';
    setInterimText('');
    setStatus((prev) => (prev === 'error' ? prev : 'idle'));
  }, [cleanupMedia]);

  const start = useCallback(async () => {
    if (activeRef.current || wantRecordingRef.current) return;

    setError(null);
    setInterimText('');
    committedRef.current = '';
    interimRef.current = '';
    pendingAudioRef.current = [];
    retryDelayRef.current = INITIAL_WS_RETRY_MS;
    setStatus('connecting');

    if (
      typeof navigator === 'undefined' ||
      !navigator.mediaDevices ||
      typeof navigator.mediaDevices.getUserMedia !== 'function'
    ) {
      const msg = 'Microphone capture is not supported in this browser.';
      setError(msg);
      setStatus('error');
      onErrorRef.current?.(msg);
      return;
    }

    const nearField = readNearFieldSettings();
    gateRef.current.reset();
    gateRef.current.updateOptions(nearField);

    let stream: MediaStream;
    try {
      stream = await navigator.mediaDevices.getUserMedia({
        audio: {
          channelCount: { ideal: 1 },
          sampleRate: { ideal: TARGET_SAMPLE_RATE },
          echoCancellation: true,
          noiseSuppression: true,
          autoGainControl: !nearField.enabled,
        },
      });
    } catch (err) {
      const msg = mapMicError(err);
      setError(msg);
      setStatus('error');
      onErrorRef.current?.(msg);
      return;
    }

    activeRef.current = true;
    wantRecordingRef.current = true;
    streamRef.current = stream;
    onSessionStartRef.current?.();

    const failSession = (message: string) => {
      const ws = wsRef.current;
      wsRef.current = null;
      cleanupMedia();
      if (ws) {
        try {
          ws.close();
        } catch {
          // ignore
        }
      }
      interimRef.current = '';
      setInterimText('');
      setError(message);
      setStatus('error');
      onErrorRef.current?.(message);
    };

    const flushPendingAudio = (socket: WebSocket) => {
      while (
        pendingAudioRef.current.length > 0 &&
        socket.readyState === WebSocket.OPEN &&
        wsReadyRef.current
      ) {
        const chunk = pendingAudioRef.current.shift()!;
        try {
          socket.send(JSON.stringify({ type: 'audio', audio: chunk }));
        } catch {
          pendingAudioRef.current.unshift(chunk);
          return;
        }
      }
    };

    const startAudioPipeline = async () => {
      if (audioStartedRef.current || !wantRecordingRef.current || !streamRef.current) return;
      audioStartedRef.current = true;
      try {
        const AudioCtxCtor =
          window.AudioContext ||
          (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
        const audioCtx = new AudioCtxCtor({ sampleRate: TARGET_SAMPLE_RATE });
        audioCtxRef.current = audioCtx;
        audioCtx.onstatechange = () => {
          if (wantRecordingRef.current && audioCtx.state === 'suspended') {
            void audioCtx.resume().catch(() => {});
          }
        };
        if (audioCtx.state === 'suspended') {
          await audioCtx.resume();
        }
        if (!wantRecordingRef.current || !streamRef.current) return;

        const source = audioCtx.createMediaStreamSource(streamRef.current);
        sourceRef.current = source;

        const highpass = audioCtx.createBiquadFilter();
        highpass.type = 'highpass';
        highpass.frequency.value = NEAR_FIELD_HIGHPASS_HZ;
        highpass.Q.value = 0.707;
        filterRef.current = highpass;

        const processor = audioCtx.createScriptProcessor(2048, 1, 1);
        processorRef.current = processor;

        const gainZero = audioCtx.createGain();
        gainZero.gain.value = 0;

        processor.onaudioprocess = (event) => {
          if (!wantRecordingRef.current) return;
          const inputData = event.inputBuffer.getChannelData(0);
          const downsampled = downsampleFloat32(inputData, audioCtx.sampleRate, TARGET_SAMPLE_RATE);
          const gated = gateRef.current.process(downsampled, TARGET_SAMPLE_RATE);
          const pcmBytes = float32ToPcm16Bytes(gated.samples);
          if (pcmBytes.length === 0) return;
          const encoded = bytesToBase64(pcmBytes);

          const socket = wsRef.current;
          if (socket && socket.readyState === WebSocket.OPEN && wsReadyRef.current) {
            try {
              socket.send(JSON.stringify({ type: 'audio', audio: encoded }));
              return;
            } catch {
              // fall through to buffer while reconnecting
            }
          }
          if (pendingAudioRef.current.length >= MAX_CLIENT_AUDIO_BUFFER) {
            pendingAudioRef.current.shift();
          }
          pendingAudioRef.current.push(encoded);
        };

        const activeSettings = readNearFieldSettings();
        if (activeSettings.enabled) {
          source.connect(highpass);
          highpass.connect(processor);
        } else {
          source.connect(processor);
        }
        processor.connect(gainZero);
        gainZero.connect(audioCtx.destination);
      } catch (err) {
        audioStartedRef.current = false;
        failSession(mapMicError(err));
      }
    };

    const scheduleReconnect = () => {
      if (!wantRecordingRef.current || retryTimerRef.current) return;
      wsReadyRef.current = false;
      promoteInterimToCommitted();
      const delay = retryDelayRef.current;
      retryDelayRef.current = Math.min(MAX_WS_RETRY_MS, retryDelayRef.current * 2);
      retryTimerRef.current = setTimeout(() => {
        retryTimerRef.current = null;
        if (wantRecordingRef.current) {
          connectSocket();
        }
      }, delay);
    };

    const connectSocket = () => {
      if (!wantRecordingRef.current) return;
      const ws = new WebSocket(getSttWebSocketUrl());
      wsRef.current = ws;

      ws.onmessage = (event) => {
        if (wsRef.current !== ws) return;
        let msg: ServerSttMessage;
        try {
          msg = JSON.parse(String(event.data)) as ServerSttMessage;
        } catch {
          return;
        }

        if (msg.type === 'ready') {
          if (!wantRecordingRef.current) return;
          retryDelayRef.current = INITIAL_WS_RETRY_MS;
          wsReadyRef.current = true;
          setError(null);
          setStatus('listening');
          void startAudioPipeline();
          flushPendingAudio(ws);
          return;
        }

        if (msg.type === 'flush_interim') {
          promoteInterimToCommitted();
          return;
        }

        if (msg.type === 'interim') {
          const text = typeof msg.text === 'string' ? msg.text : '';
          interimRef.current = text;
          setInterimText(text);
          onTranscriptUpdateRef.current?.(committedRef.current, interimRef.current);
          return;
        }

        if (msg.type === 'final') {
          const segment = typeof msg.text === 'string' ? msg.text.trim() : '';
          if (segment) {
            committedRef.current = committedRef.current
              ? `${committedRef.current} ${segment}`
              : segment;
          }
          interimRef.current = '';
          setInterimText('');
          onTranscriptUpdateRef.current?.(committedRef.current, '');
          return;
        }

        if (msg.type === 'error') {
          if (msg.fatal) {
            failSession(msg.error || 'Live transcription failed.');
            return;
          }
          try {
            ws.close();
          } catch {
            // ignore
          }
          return;
        }

        if (msg.type === 'closed') {
          if (wsRef.current === ws) {
            wsRef.current = null;
          }
          if (wantRecordingRef.current) {
            scheduleReconnect();
          } else {
            cleanupMedia();
            interimRef.current = '';
            setInterimText('');
            setStatus((prev) => (prev === 'error' ? prev : 'idle'));
          }
        }
      };

      ws.onerror = () => {
        if (wsRef.current !== ws || !wantRecordingRef.current) return;
        try {
          ws.close();
        } catch {
          // ignore
        }
      };

      ws.onclose = () => {
        if (wsRef.current === ws) {
          wsRef.current = null;
        }
        if (wantRecordingRef.current) {
          scheduleReconnect();
        }
      };
    };

    connectSocket();
  }, [cleanupMedia, promoteInterimToCommitted]);

  const toggle = useCallback(() => {
    if (wantRecordingRef.current || activeRef.current || status === 'connecting' || status === 'listening') {
      stop();
    } else {
      void start();
    }
  }, [start, status, stop]);

  const clearError = useCallback(() => {
    setError(null);
    setStatus((prev) => (prev === 'error' ? 'idle' : prev));
  }, []);

  useEffect(() => {
    const onSettingsChanged = (event: Event) => {
      const detail = (event as CustomEvent<NearFieldSettings>).detail;
      const next = detail ?? readNearFieldSettings();
      gateRef.current.updateOptions(next);
    };
    window.addEventListener(NEAR_FIELD_SETTINGS_EVENT, onSettingsChanged);
    return () => {
      window.removeEventListener(NEAR_FIELD_SETTINGS_EVENT, onSettingsChanged);
      stop();
    };
  }, [stop]);

  return {
    status,
    isConnecting: status === 'connecting',
    isListening: status === 'listening',
    isActive: status === 'connecting' || status === 'listening',
    interimText,
    error,
    start,
    stop,
    toggle,
    clearError,
  };
}
