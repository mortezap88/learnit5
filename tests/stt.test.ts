import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  bytesToBase64,
  computeRmsDb,
  createNearFieldGate,
  downsampleFloat32,
  float32ToPcm16Bytes,
  mergeTranscript,
} from '../src/utils/stt.ts';

function makeSine(amplitude: number, length: number, sampleRate = 16000, freq = 440): Float32Array {
  const out = new Float32Array(length);
  for (let i = 0; i < length; i++) {
    out[i] = amplitude * Math.sin((2 * Math.PI * freq * i) / sampleRate);
  }
  return out;
}

describe('STT audio and transcript helpers', () => {
  it('passes through 16kHz audio unchanged', () => {
    const input = new Float32Array([0, 0.25, -0.5, 1]);
    const out = downsampleFloat32(input, 16000, 16000);
    assert.equal(out.length, input.length);
    assert.deepEqual(Array.from(out), Array.from(input));
  });

  it('downsamples 48kHz audio to 16kHz by averaging buckets', () => {
    const input = new Float32Array([0.3, 0.3, 0.3, -0.6, -0.6, -0.6]);
    const out = downsampleFloat32(input, 48000, 16000);
    assert.equal(out.length, 2);
    assert.ok(Math.abs(out[0] - 0.3) < 1e-6);
    assert.ok(Math.abs(out[1] + 0.6) < 1e-6);
  });

  it('clamps and encodes Float32 samples to little-endian PCM16 bytes', () => {
    const samples = new Float32Array([-2, 0, 1, 2]);
    const bytes = float32ToPcm16Bytes(samples);
    assert.equal(bytes.length, 8);
    const view = new DataView(bytes.buffer);
    assert.equal(view.getInt16(0, true), -32768);
    assert.equal(view.getInt16(2, true), 0);
    assert.equal(view.getInt16(4, true), 32767);
    assert.equal(view.getInt16(6, true), 32767);
    assert.ok(bytesToBase64(bytes).length > 0);
  });

  it('merges base, committed, and interim transcripts with space separator', () => {
    assert.equal(mergeTranscript('', 'hello', 'world', ' '), 'hello world');
    assert.equal(mergeTranscript('Existing note', 'added', 'now', ' '), 'Existing note added now');
    assert.equal(mergeTranscript('Existing note ', 'added', '', ' '), 'Existing note added');
    assert.equal(mergeTranscript('Keep me', '', '', ' '), 'Keep me');
  });

  it('merges notebook transcripts with paragraph breaks', () => {
    assert.equal(mergeTranscript('# Title\n', 'First sentence', 'draft', '\n\n'), '# Title\n\nFirst sentence draft');
    assert.equal(mergeTranscript('', 'Only speech', '', '\n\n'), 'Only speech');
  });

  it('computes accurate RMS dBFS and gates distant voices while keeping close speech and short pauses', () => {
    assert.equal(computeRmsDb(new Float32Array(320)), -100);
    const quietDistant = makeSine(0.015, 3200); // ~ -39.5 dBFS (distant background speech)
    const closeSpeech = makeSine(0.15, 3200); // ~ -19.5 dBFS (close speech <= 20 cm)
    const softTail = makeSine(0.025, 1600); // ~ -35 dBFS (between close -36 and open -30)

    assert.ok(computeRmsDb(quietDistant) < -35);
    assert.ok(computeRmsDb(closeSpeech) > -25);

    const gate = createNearFieldGate({
      enabled: true,
      thresholdDb: -30,
      hysteresisDb: 6,
      holdMs: 120,
      fadeInMs: 10,
      fadeOutMs: 20,
    });

    // Distant chatter stays completely muted (all zeros)
    const distantOut = gate.process(quietDistant, 16000);
    assert.equal(distantOut.isOpen, false);
    assert.ok(distantOut.samples.every((s) => s === 0));

    // Close speech opens the gate and passes strong audio
    const closeOut = gate.process(closeSpeech, 16000);
    assert.equal(closeOut.isOpen, true);
    assert.ok(computeRmsDb(closeOut.samples) > -25);

    // Soft trailing consonant stays open via hysteresis
    const tailOut = gate.process(softTail, 16000);
    assert.equal(tailOut.isOpen, true);

    // After hold time expires on quiet audio, gate smoothly closes back to silence
    const silence = new Float32Array(4800); // 300 ms
    const afterHold = gate.process(silence, 16000);
    assert.equal(afterHold.isOpen, false);
    const distantAgain = gate.process(quietDistant, 16000);
    assert.equal(distantAgain.isOpen, false);
    assert.ok(distantAgain.samples.every((s) => s === 0));

    // When disabled, distant audio passes straight through untouched
    gate.updateOptions({ enabled: false });
    const bypassed = gate.process(quietDistant, 16000);
    assert.equal(bypassed.isOpen, true);
    assert.deepEqual(Array.from(bypassed.samples), Array.from(quietDistant));
  });
});
