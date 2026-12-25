/**
 * Pure audio resampling, PCM16 encoding, and transcript merging helpers for Live STT.
 * Shared between client hook and Node unit tests (no browser globals required).
 */

export const TARGET_SAMPLE_RATE = 16000;

/**
 * Downsamples mono Float32 PCM samples from inputSampleRate to targetSampleRate (default 16 kHz)
 * using simple averaging per output bucket to avoid aliasing artifacts.
 */
export function downsampleFloat32(
  input: Float32Array,
  inputSampleRate: number,
  targetSampleRate = TARGET_SAMPLE_RATE,
): Float32Array {
  if (input.length === 0) return new Float32Array(0);
  if (
    !Number.isFinite(inputSampleRate) ||
    inputSampleRate <= 0 ||
    Math.abs(inputSampleRate - targetSampleRate) < 1
  ) {
    return input;
  }

  if (inputSampleRate < targetSampleRate) {
    // Linear interpolation upsampling (rare, e.g., 8 kHz mic).
    const ratio = inputSampleRate / targetSampleRate;
    const outLength = Math.max(1, Math.round(input.length / ratio));
    const output = new Float32Array(outLength);
    for (let i = 0; i < outLength; i++) {
      const pos = i * ratio;
      const idx = Math.floor(pos);
      const frac = pos - idx;
      const a = input[idx] ?? 0;
      const b = input[Math.min(idx + 1, input.length - 1)] ?? a;
      output[i] = a + (b - a) * frac;
    }
    return output;
  }

  const ratio = inputSampleRate / targetSampleRate;
  const outLength = Math.max(1, Math.floor(input.length / ratio));
  const output = new Float32Array(outLength);
  let offsetResult = 0;
  let offsetBuffer = 0;
  while (offsetResult < outLength) {
    const nextOffsetBuffer = Math.min(
      input.length,
      Math.round((offsetResult + 1) * ratio),
    );
    let accum = 0;
    let count = 0;
    for (let i = offsetBuffer; i < nextOffsetBuffer; i++) {
      accum += input[i];
      count++;
    }
    output[offsetResult] = count > 0 ? accum / count : input[Math.min(offsetBuffer, input.length - 1)];
    offsetResult++;
    offsetBuffer = nextOffsetBuffer;
  }
  return output;
}

/**
 * Converts mono Float32 samples [-1, 1] into little-endian 16-bit signed PCM bytes.
 */
export function float32ToPcm16Bytes(samples: Float32Array): Uint8Array {
  const buffer = new ArrayBuffer(samples.length * 2);
  const view = new DataView(buffer);
  for (let i = 0; i < samples.length; i++) {
    const clamped = Math.max(-1, Math.min(1, samples[i]));
    const int16 = clamped < 0 ? Math.round(clamped * 0x8000) : Math.round(clamped * 0x7fff);
    view.setInt16(i * 2, int16, true);
  }
  return new Uint8Array(buffer);
}

/**
 * Encodes a Uint8Array to base64 in both browser and Node environments.
 */
export function bytesToBase64(bytes: Uint8Array): string {
  if (typeof Buffer !== 'undefined') {
    return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString('base64');
  }
  let binary = '';
  const chunkSize = 0x8000;
  for (let i = 0; i < bytes.length; i += chunkSize) {
    const slice = bytes.subarray(i, Math.min(i + chunkSize, bytes.length));
    binary += String.fromCharCode(...slice);
  }
  return btoa(binary);
}

/**
 * Combines base text, finalized dictated text, and live interim text cleanly without
 * duplicating spaces or leaving awkward leading/trailing whitespace.
 */
export function mergeTranscript(
  baseText: string,
  committedText: string,
  interimText: string,
  separator: ' ' | '\n\n' = ' ',
): string {
  const spokenParts = [committedText.trim(), interimText.trim()].filter(Boolean);
  const spoken = spokenParts.join(' ');
  if (!spoken) return baseText;
  if (!baseText.trim()) return spoken;

  if (separator === '\n\n') {
    const trimmedRight = baseText.replace(/\s+$/, '');
    return `${trimmedRight}\n\n${spoken}`;
  }

  const endsWithWhitespace = /\s$/.test(baseText);
  return endsWithWhitespace ? `${baseText}${spoken}` : `${baseText} ${spoken}`;
}

export const NEAR_FIELD_SETTINGS_KEY = 'matn.micNearField.v1';
export const NEAR_FIELD_SETTINGS_EVENT = 'matn:mic-settings-changed';
export const DEFAULT_NEAR_FIELD_THRESHOLD_DB = -30;
export const NEAR_FIELD_MIN_THRESHOLD_DB = -50;
export const NEAR_FIELD_MAX_THRESHOLD_DB = -12;
export const NEAR_FIELD_HYSTERESIS_DB = 6;
export const NEAR_FIELD_HOLD_MS = 320;
export const NEAR_FIELD_HIGHPASS_HZ = 110;
export const NEAR_FIELD_FADE_IN_MS = 12;
export const NEAR_FIELD_FADE_OUT_MS = 60;

export interface NearFieldSettings {
  /** When true, disables browser Auto Gain Control, adds a high-pass filter, and gates distant voices. */
  enabled: boolean;
  /** Open threshold in dBFS (higher/closer to 0 = stricter, picks up only closer speech). */
  thresholdDb: number;
}

export const DEFAULT_NEAR_FIELD_SETTINGS: NearFieldSettings = {
  enabled: true,
  thresholdDb: DEFAULT_NEAR_FIELD_THRESHOLD_DB,
};

export function clampNearFieldThresholdDb(value: number): number {
  if (!Number.isFinite(value)) return DEFAULT_NEAR_FIELD_THRESHOLD_DB;
  return Math.max(
    NEAR_FIELD_MIN_THRESHOLD_DB,
    Math.min(NEAR_FIELD_MAX_THRESHOLD_DB, Math.round(value)),
  );
}

export function readNearFieldSettings(): NearFieldSettings {
  if (typeof localStorage === 'undefined') {
    return { ...DEFAULT_NEAR_FIELD_SETTINGS };
  }
  try {
    const raw = localStorage.getItem(NEAR_FIELD_SETTINGS_KEY);
    if (!raw) return { ...DEFAULT_NEAR_FIELD_SETTINGS };
    const parsed = JSON.parse(raw) as Partial<NearFieldSettings>;
    return {
      enabled: typeof parsed.enabled === 'boolean' ? parsed.enabled : true,
      thresholdDb:
        typeof parsed.thresholdDb === 'number'
          ? clampNearFieldThresholdDb(parsed.thresholdDb)
          : DEFAULT_NEAR_FIELD_THRESHOLD_DB,
    };
  } catch {
    return { ...DEFAULT_NEAR_FIELD_SETTINGS };
  }
}

export function writeNearFieldSettings(settings: NearFieldSettings): void {
  const normalized: NearFieldSettings = {
    enabled: Boolean(settings.enabled),
    thresholdDb: clampNearFieldThresholdDb(settings.thresholdDb),
  };
  if (typeof localStorage !== 'undefined') {
    try {
      localStorage.setItem(NEAR_FIELD_SETTINGS_KEY, JSON.stringify(normalized));
    } catch {
      // ignore storage quota errors
    }
  }
  if (typeof window !== 'undefined' && typeof window.dispatchEvent === 'function') {
    window.dispatchEvent(new CustomEvent(NEAR_FIELD_SETTINGS_EVENT, { detail: normalized }));
  }
}

/** Computes RMS loudness in dBFS (clamped at -100 dBFS for digital silence). */
export function computeRmsDb(samples: Float32Array): number {
  if (samples.length === 0) return -100;
  let sumSq = 0;
  for (let i = 0; i < samples.length; i++) {
    const s = samples[i];
    sumSq += s * s;
  }
  const rms = Math.sqrt(sumSq / samples.length);
  if (rms <= 1e-5) return -100;
  return Math.max(-100, Math.min(0, 20 * Math.log10(rms)));
}

export interface NearFieldGateOptions {
  enabled?: boolean;
  thresholdDb?: number;
  hysteresisDb?: number;
  holdMs?: number;
  fadeInMs?: number;
  fadeOutMs?: number;
}

export interface NearFieldGateResult {
  samples: Float32Array;
  isOpen: boolean;
  levelDb: number;
}

/**
 * Stateful near-field voice gate using 20 ms sub-frames, hysteresis, hold time,
 * and smooth attack/release ramps. Emits exact digital silence when closed so
 * distant background speech never reaches Live STT while keeping the stream continuous.
 */
export function createNearFieldGate(initial: NearFieldGateOptions = {}) {
  let enabled = initial.enabled ?? true;
  let thresholdDb = clampNearFieldThresholdDb(initial.thresholdDb ?? DEFAULT_NEAR_FIELD_THRESHOLD_DB);
  let hysteresisDb =
    typeof initial.hysteresisDb === 'number' && initial.hysteresisDb >= 0
      ? initial.hysteresisDb
      : NEAR_FIELD_HYSTERESIS_DB;
  let holdMs =
    typeof initial.holdMs === 'number' && initial.holdMs >= 0
      ? initial.holdMs
      : NEAR_FIELD_HOLD_MS;
  const fadeInMs =
    typeof initial.fadeInMs === 'number' && initial.fadeInMs > 0
      ? initial.fadeInMs
      : NEAR_FIELD_FADE_IN_MS;
  const fadeOutMs =
    typeof initial.fadeOutMs === 'number' && initial.fadeOutMs > 0
      ? initial.fadeOutMs
      : NEAR_FIELD_FADE_OUT_MS;

  let isOpen = false;
  let holdRemainingSamples = 0;
  let currentGain = 0;

  return {
    updateOptions(patch: Partial<NearFieldGateOptions>) {
      if (typeof patch.enabled === 'boolean') {
        enabled = patch.enabled;
        if (!enabled) {
          isOpen = true;
          currentGain = 1;
        }
      }
      if (typeof patch.thresholdDb === 'number') {
        thresholdDb = clampNearFieldThresholdDb(patch.thresholdDb);
      }
      if (typeof patch.hysteresisDb === 'number' && patch.hysteresisDb >= 0) {
        hysteresisDb = patch.hysteresisDb;
      }
      if (typeof patch.holdMs === 'number' && patch.holdMs >= 0) {
        holdMs = patch.holdMs;
      }
    },

    reset() {
      isOpen = false;
      holdRemainingSamples = 0;
      currentGain = 0;
    },

    process(input: Float32Array, sampleRate = TARGET_SAMPLE_RATE): NearFieldGateResult {
      if (input.length === 0) {
        return { samples: input, isOpen, levelDb: -100 };
      }
      if (!enabled) {
        return {
          samples: input,
          isOpen: true,
          levelDb: computeRmsDb(input),
        };
      }

      const safeRate = Number.isFinite(sampleRate) && sampleRate > 0 ? sampleRate : TARGET_SAMPLE_RATE;
      const subFrameSize = Math.max(32, Math.round(safeRate * 0.02)); // 20 ms
      const holdSamplesTotal = Math.round((safeRate * holdMs) / 1000);
      const attackStep = 1 / Math.max(1, Math.round((safeRate * fadeInMs) / 1000));
      const releaseStep = 1 / Math.max(1, Math.round((safeRate * fadeOutMs) / 1000));
      const closeThresholdDb = thresholdDb - hysteresisDb;

      const output = new Float32Array(input.length);
      let maxLevelDb = -100;

      for (let start = 0; start < input.length; start += subFrameSize) {
        const end = Math.min(input.length, start + subFrameSize);
        const sub = input.subarray(start, end);
        const levelDb = computeRmsDb(sub);
        if (levelDb > maxLevelDb) maxLevelDb = levelDb;

        if (levelDb >= thresholdDb) {
          isOpen = true;
          holdRemainingSamples = holdSamplesTotal;
        } else if (isOpen) {
          if (levelDb >= closeThresholdDb) {
            holdRemainingSamples = holdSamplesTotal;
          } else {
            holdRemainingSamples = Math.max(0, holdRemainingSamples - sub.length);
            if (holdRemainingSamples === 0) {
              isOpen = false;
            }
          }
        }

        const targetGain = isOpen ? 1 : 0;

        for (let i = start; i < end; i++) {
          if (currentGain < targetGain) {
            currentGain = Math.min(1, currentGain + attackStep);
          } else if (currentGain > targetGain) {
            currentGain = Math.max(0, currentGain - releaseStep);
          }
          output[i] = currentGain === 0 ? 0 : input[i] * currentGain;
        }
      }

      return { samples: output, isOpen, levelDb: maxLevelDb };
    },
  };
}

