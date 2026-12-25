import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  DUAL_MASS_SPRING,
  computeDocDip,
  computeDualMassMetrics,
  stepSpring,
  type SpringState,
} from '../src/hooks/useDualMassDrawer.ts';

function simulate(
  target: number,
  initial: number,
  k: number,
  c: number,
  durationSec = 2.0,
) {
  const sp: SpringState = { x: initial, v: 0, target };
  const samples: number[] = [];
  const steps = Math.round(durationSec / DUAL_MASS_SPRING.substepSec);
  for (let i = 0; i < steps; i++) {
    stepSpring(sp, k, c, DUAL_MASS_SPRING.substepSec);
    samples.push(sp.x);
  }
  return { final: sp, samples };
}

describe('dual-mass spring physics', () => {
  it('chat spring is snappier and overshoots more than the heavier doc spring on open', () => {
    const chat = simulate(1, 0, DUAL_MASS_SPRING.chatOpen.k, DUAL_MASS_SPRING.chatOpen.c);
    const doc = simulate(1, 0, DUAL_MASS_SPRING.docOpen.k, DUAL_MASS_SPRING.docOpen.c);

    const chatPeak = Math.max(...chat.samples);
    const docPeak = Math.max(...doc.samples);

    // Chat overshoots ~7.7%, doc ~3.2%
    assert.ok(chatPeak > 1.05 && chatPeak < 1.12, `chatPeak=${chatPeak}`);
    assert.ok(docPeak > 1.01 && docPeak < 1.06, `docPeak=${docPeak}`);
    assert.ok(chatPeak > docPeak, 'chat spring should overshoot more than doc spring');

    // Mid-flight (~120ms), lighter chat card leads heavier doc card
    const idx120ms = Math.round(0.12 / DUAL_MASS_SPRING.substepSec);
    assert.ok(
      chat.samples[idx120ms] > doc.samples[idx120ms],
      'chat card should lead doc card mid-flight',
    );

    // Both settle accurately to 1.0
    assert.ok(Math.abs(chat.final.x - 1) < 0.001);
    assert.ok(Math.abs(doc.final.x - 1) < 0.001);
  });

  it('both springs close cleanly to 0 without negative overshoot', () => {
    const chat = simulate(0, 1, DUAL_MASS_SPRING.chatClose.k, DUAL_MASS_SPRING.chatClose.c);
    const doc = simulate(0, 1, DUAL_MASS_SPRING.docClose.k, DUAL_MASS_SPRING.docClose.c);

    const chatMin = Math.min(...chat.samples);
    const docMin = Math.min(...doc.samples);

    assert.ok(chatMin >= -0.001, `chatMin=${chatMin}`);
    assert.ok(docMin >= -0.001, `docMin=${docMin}`);
    assert.ok(Math.abs(chat.final.x) < 0.001);
    assert.ok(Math.abs(doc.final.x) < 0.001);
  });

  it('computes exact zero-reflow gutters and clamps scale and compact breakpoint', () => {
    const desktop = computeDualMassMetrics({
      width: 1440,
      drawerWidth: 248,
      gutter: 18,
      splitRatio: 0.46,
      compactBreakpoint: 1024,
    });
    assert.equal(desktop.compact, false);
    assert.equal(desktop.chatTx, 266);
    assert.ok(desktop.s >= 0.52 && desktop.s <= 0.88);
    // Right edge of scaled chat card + gutter equals left edge of scaled doc card
    const cw = 1440 * 0.46;
    const chatRight = desktop.chatTx + cw * desktop.s;
    const docLeft = cw + desktop.docTx;
    assert.ok(Math.abs(docLeft - chatRight - 18) < 0.001);

    const mobile = computeDualMassMetrics({
      width: 390,
      drawerWidth: 248,
      gutter: 18,
      splitRatio: 0.46,
      compactBreakpoint: 1024,
    });
    assert.equal(mobile.compact, true);
    assert.equal(mobile.s, 0.52);
  });

  it('computes a parabolic downward dip that starts and ends at 0 and peaks at x=0.5', () => {
    assert.equal(computeDocDip(0, 30), 0);
    assert.equal(computeDocDip(1, 30), 0);
    assert.equal(computeDocDip(1.07, 30), 0);
    assert.equal(computeDocDip(0.5, 30), 7.5);
  });
});
