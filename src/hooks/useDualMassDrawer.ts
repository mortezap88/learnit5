import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";

export interface SpringState {
  x: number;
  v: number;
  target: number;
}

export interface DualMassLayoutMetrics {
  W: number;
  d: number;
  g: number;
  s: number;
  chatTx: number;
  docTx: number;
  compact: boolean;
}

export interface DualMassDrawerOptions {
  isOpen: boolean;
  onClose: () => void;
  /** Left drawer width in px (default: 248) */
  drawerWidth?: number;
  /** Gutter between drawer, chat card, and doc card in px (default: 18) */
  gutter?: number;
  /** Left chat pane width fraction (default: 0.46 to match Matn) */
  splitRatio?: number;
  /** Below this viewport width, only the active mobile pane animates (default: 1024 to match Tailwind lg:) */
  compactBreakpoint?: number;
  /** Active pane shown when viewport < compactBreakpoint (default: 'chat') */
  activeMobilePane?: "chat" | "notebook";
  /** Corner radius when open in px (default: 16) */
  borderRadius?: number;
  /** Subtle downward arc height on the textbook card mid-flight (default: 30 -> 7.5px peak) */
  docDipFactor?: number;
  /** RGB triplet matching the closed split-pane divider color (light mode) */
  dividerRgb?: string;
  /** RGB triplet matching the closed split-pane divider color (dark mode) */
  darkDividerRgb?: string;
}

export const DUAL_MASS_SPRING = {
  chatOpen: { k: 250, c: 20 },
  chatClose: { k: 350, c: 38 },
  docOpen: { k: 165, c: 19 },
  docClose: { k: 290, c: 35 },
  substepSec: 0.004,
  maxDtSec: 0.05,
} as const;

export const clamp = (n: number, min: number, max: number) =>
  Math.max(min, Math.min(max, n));

export function stepSpring(sp: SpringState, k: number, c: number, dt: number): void {
  const a = -k * (sp.x - sp.target) - c * sp.v;
  sp.v += a * dt;
  sp.x += sp.v * dt;
}

export function computeDocDip(xd: number, docDipFactor: number): number {
  return xd > 0 && xd < 1 ? docDipFactor * xd * (1 - xd) : 0;
}

export function computeDualMassMetrics(params: {
  width: number;
  drawerWidth: number;
  gutter: number;
  splitRatio: number;
  compactBreakpoint: number;
}): DualMassLayoutMetrics {
  const W = Math.max(320, params.width);
  const compact = W < params.compactBreakpoint;
  const cw = W * params.splitRatio;
  const s = clamp(
    (W - (params.drawerWidth + 3 * params.gutter)) / W,
    0.52,
    0.88
  );
  const chatTx = params.drawerWidth + params.gutter;
  const docTx = params.drawerWidth + 2 * params.gutter - (1 - s) * cw;

  return {
    W,
    d: params.drawerWidth,
    g: params.gutter,
    s,
    chatTx,
    docTx,
    compact,
  };
}

function setInert(el: HTMLElement | null, inert: boolean): void {
  if (!el) return;
  (el as HTMLElement & { inert: boolean }).inert = inert;
}

export function useDualMassDrawer({
  isOpen,
  onClose,
  drawerWidth = 248,
  gutter = 18,
  splitRatio = 0.46,
  compactBreakpoint = 1024,
  activeMobilePane = "chat",
  borderRadius = 16,
  docDipFactor = 30,
  dividerRgb = "229, 231, 235",
  darkDividerRgb = "30, 30, 30",
}: DualMassDrawerOptions) {
  const stageRef = useRef<HTMLDivElement | null>(null);
  const [stageEl, setStageEl] = useState<HTMLDivElement | null>(null);
  const setStageRef = useCallback((node: HTMLDivElement | null) => {
    stageRef.current = node;
    setStageEl(node);
  }, []);
  const drawerRef = useRef<HTMLElement | null>(null);
  const chatRef = useRef<HTMLElement | null>(null);
  const docRef = useRef<HTMLElement | null>(null);
  const dividerRef = useRef<HTMLDivElement | null>(null);
  const chatScrimRef = useRef<HTMLDivElement | null>(null);
  const docScrimRef = useRef<HTMLDivElement | null>(null);

  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;

  const isOpenRef = useRef(isOpen);
  isOpenRef.current = isOpen;

  const mobilePaneRef = useRef(activeMobilePane);
  mobilePaneRef.current = activeMobilePane;

  const rafRef = useRef<number | null>(null);
  const lastTimeRef = useRef<number>(0);
  const reducedMotionRef = useRef<boolean>(false);

  const spChat = useRef<SpringState>({
    x: isOpen ? 1 : 0,
    v: 0,
    target: isOpen ? 1 : 0,
  });
  const spDoc = useRef<SpringState>({
    x: isOpen ? 1 : 0,
    v: 0,
    target: isOpen ? 1 : 0,
  });

  const metricsRef = useRef<DualMassLayoutMetrics>(
    computeDualMassMetrics({
      width: 1280,
      drawerWidth,
      gutter,
      splitRatio,
      compactBreakpoint,
    })
  );

  const renderRef = useRef<() => void>(() => {});
  renderRef.current = () => {
    const drawerEl = drawerRef.current;
    const chatEl = chatRef.current;
    const docEl = docRef.current;
    const dividerEl = dividerRef.current;
    const chatScrimEl = chatScrimRef.current;
    const docScrimEl = docScrimRef.current;
    const m = metricsRef.current;
    const isDark =
      typeof document !== "undefined" &&
      document.documentElement.classList.contains("dark");
    const activeDividerRgb = isDark ? darkDividerRgb : dividerRgb;

    // Clamp only < 0 to prevent stray gap off left edge; preserve > 1 overshoot
    const xc = Math.max(0, spChat.current.x);
    const xd = Math.max(0, spDoc.current.x);
    const ac = clamp(xc, 0, 1);
    const ad = clamp(xd, 0, 1);

    const settledClosed =
      !isOpenRef.current &&
      spChat.current.x === 0 &&
      spChat.current.v === 0 &&
      spDoc.current.x === 0 &&
      spDoc.current.v === 0;

    const compactTargetScale = 0.92;
    const cRad = clamp(borderRadius * xc, 0, borderRadius + 6);
    const chatShadow = isDark
      ? `-14px 22px 48px rgba(0, 0, 0, ${(0.55 * ac).toFixed(3)}), 0 0 0 1px rgba(255, 255, 255, ${(0.08 * ac).toFixed(3)})`
      : `-12px 20px 44px rgba(15, 23, 42, ${(0.15 * ac).toFixed(3)}), 0 0 0 1px rgba(15, 23, 42, ${(0.06 * ac).toFixed(3)})`;
    const docShadow = isDark
      ? `0 20px 44px rgba(0, 0, 0, ${(0.45 * ad).toFixed(3)}), 0 0 0 1px rgba(255, 255, 255, ${(0.07 * ad).toFixed(3)})`
      : `0 18px 40px rgba(15, 23, 42, ${(0.12 * ad).toFixed(3)}), 0 0 0 1px rgba(15, 23, 42, ${(0.06 * ad).toFixed(3)})`;

    // ── Chat Card (Lighter, faster spring) ──────────────────────
    if (chatEl) {
      if (settledClosed || (m.compact && mobilePaneRef.current !== "chat")) {
        // Clear transform at rest so text stays sharp and fixed modals work normally
        chatEl.style.transform = "";
        chatEl.style.borderRadius = "";
        chatEl.style.boxShadow = "";
        chatEl.style.borderRightColor = "";
      } else {
        const targetScale = m.compact ? compactTargetScale : m.s;
        const cTx = m.chatTx * xc;
        const cS = 1 - (1 - targetScale) * xc;

        chatEl.style.transform = `translate3d(${cTx.toFixed(2)}px, 0, 0) scale(${cS.toFixed(4)})`;
        chatEl.style.borderRadius = `${cRad.toFixed(2)}px`;
        chatEl.style.borderRightColor = `rgba(${activeDividerRgb}, ${(1 - ac).toFixed(3)})`;
        chatEl.style.boxShadow = chatShadow;
      }
    }

    // ── Textbook / Doc Card (Heavier, slower spring + subtle downward arc) ──
    if (docEl) {
      if (settledClosed || (m.compact && mobilePaneRef.current !== "notebook")) {
        docEl.style.transform = "";
        docEl.style.borderRadius = "";
        docEl.style.boxShadow = "";
      } else if (m.compact) {
        const dTx = m.chatTx * xc;
        const dS = 1 - (1 - compactTargetScale) * xc;
        docEl.style.transform = `translate3d(${dTx.toFixed(2)}px, 0, 0) scale(${dS.toFixed(4)})`;
        docEl.style.borderRadius = `${cRad.toFixed(2)}px`;
        docEl.style.boxShadow = chatShadow;
      } else {
        const dTx = m.docTx * xd;
        const dS = 1 - (1 - m.s) * xd;
        const dRad = clamp(borderRadius * xd, 0, borderRadius + 6);
        const dDip = computeDocDip(xd, docDipFactor);

        docEl.style.transform = `translate3d(${dTx.toFixed(2)}px, ${dDip.toFixed(2)}px, 0) scale(${dS.toFixed(4)})`;
        docEl.style.borderRadius = `${dRad.toFixed(2)}px`;
        docEl.style.boxShadow = docShadow;
      }
    }

    // ── Split Divider (fades away seamlessly as cards pull apart) ──────────
    if (dividerEl) {
      if (settledClosed && !m.compact) {
        dividerEl.style.opacity = "1";
        dividerEl.style.pointerEvents = "auto";
      } else if (m.compact) {
        dividerEl.style.opacity = "0";
        dividerEl.style.pointerEvents = "none";
      } else {
        dividerEl.style.opacity = Math.max(0, 1 - ac * 2.5).toFixed(3);
        dividerEl.style.pointerEvents = isOpenRef.current || ac > 0.01 ? "none" : "auto";
      }
    }

    // ── Recessed Left Drawer ────────────────────────────────────
    const active = isOpenRef.current || xc > 0.001 || xd > 0.001;
    if (drawerEl) {
      if (settledClosed) {
        drawerEl.style.transform = "";
        drawerEl.style.opacity = "0";
        drawerEl.style.visibility = "hidden";
        drawerEl.style.pointerEvents = "none";
      } else {
        drawerEl.style.transform = `translate3d(${(-26 * (1 - xc)).toFixed(2)}px, 0, 0) scale(${(
          0.95 +
          0.05 * clamp(xc, 0, 1.05)
        ).toFixed(4)})`;
        drawerEl.style.opacity = ac.toFixed(3);
        drawerEl.style.visibility = active ? "visible" : "hidden";
        drawerEl.style.pointerEvents = isOpenRef.current ? "auto" : "none";
      }
    }

    // ── Click-to-Close Scrims ───────────────────────────────────
    if (chatScrimEl) {
      const showChatScrim = active && (!m.compact || mobilePaneRef.current === "chat");
      chatScrimEl.style.opacity = ac.toFixed(3);
      chatScrimEl.style.visibility = showChatScrim ? "visible" : "hidden";
      chatScrimEl.style.pointerEvents =
        isOpenRef.current && (!m.compact || mobilePaneRef.current === "chat") ? "auto" : "none";
    }
    if (docScrimEl) {
      const showDocScrim = active && (!m.compact || mobilePaneRef.current === "notebook");
      docScrimEl.style.opacity = (m.compact ? ac : ad).toFixed(3);
      docScrimEl.style.visibility = showDocScrim ? "visible" : "hidden";
      docScrimEl.style.pointerEvents =
        isOpenRef.current && (!m.compact || mobilePaneRef.current === "notebook") ? "auto" : "none";
    }
  };

  // Measure container & compute exact zero-reflow gutters
  useLayoutEffect(() => {
    if (!stageEl) return;

    const measure = () => {
      const W = Math.max(320, stageEl.clientWidth || window.innerWidth);
      metricsRef.current = computeDualMassMetrics({
        width: W,
        drawerWidth,
        gutter,
        splitRatio,
        compactBreakpoint,
      });
      stageEl.style.setProperty("--dual-drawer-w", `${drawerWidth}px`);
      stageEl.style.setProperty("--dual-split", `${splitRatio * 100}%`);
      renderRef.current();
    };

    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(stageEl);

    return () => {
      ro.disconnect();
    };
  }, [stageEl, drawerWidth, gutter, splitRatio, compactBreakpoint, activeMobilePane]);

  // Re-render card shadows/dividers immediately if system theme flips while open
  useEffect(() => {
    if (typeof MutationObserver === "undefined") return;
    const obs = new MutationObserver(() => renderRef.current());
    obs.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ["class"],
    });
    return () => obs.disconnect();
  }, []);

  // Track prefers-reduced-motion dynamically
  useEffect(() => {
    const mq = window.matchMedia("(prefers-reduced-motion: reduce)");
    reducedMotionRef.current = mq.matches;
    const onChange = (e: MediaQueryListEvent) => {
      reducedMotionRef.current = e.matches;
    };
    mq.addEventListener("change", onChange);
    return () => mq.removeEventListener("change", onChange);
  }, []);

  // Cancel any live RAF on unmount
  useEffect(() => {
    return () => {
      if (rafRef.current !== null) {
        cancelAnimationFrame(rafRef.current);
        rafRef.current = null;
      }
    };
  }, []);

  // Accessibility & Escape key
  useEffect(() => {
    setInert(drawerRef.current, !isOpen);
    drawerRef.current?.setAttribute("aria-hidden", String(!isOpen));

    const onKeyDown = (e: KeyboardEvent) => {
      if (isOpenRef.current && e.key === "Escape") {
        onCloseRef.current();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [isOpen]);

  // Drive the dual-mass springs whenever isOpen changes
  useEffect(() => {
    const target = isOpen ? 1 : 0;
    spChat.current.target = target;
    spDoc.current.target = target;

    if (reducedMotionRef.current) {
      if (rafRef.current !== null) {
        cancelAnimationFrame(rafRef.current);
        rafRef.current = null;
      }
      spChat.current.x = target;
      spChat.current.v = 0;
      spDoc.current.x = target;
      spDoc.current.v = 0;
      renderRef.current();
      return;
    }

    const alreadySettled =
      spChat.current.x === target &&
      spChat.current.v === 0 &&
      spDoc.current.x === target &&
      spDoc.current.v === 0;

    if (alreadySettled) {
      renderRef.current();
      return;
    }

    const tick = (now: number) => {
      if (!lastTimeRef.current) lastTimeRef.current = now;
      let rem = Math.min(
        DUAL_MASS_SPRING.maxDtSec,
        (now - lastTimeRef.current) / 1000
      );
      lastTimeRef.current = now;

      // Chat: lighter, snappier (~7.7% overshoot on open, overdamped on close)
      const chatCfg =
        spChat.current.target === 1
          ? DUAL_MASS_SPRING.chatOpen
          : DUAL_MASS_SPRING.chatClose;
      // Doc: heavier, slower lag (~3.2% overshoot on open, overdamped on close)
      const docCfg =
        spDoc.current.target === 1
          ? DUAL_MASS_SPRING.docOpen
          : DUAL_MASS_SPRING.docClose;

      while (rem > 0) {
        const dt = Math.min(rem, DUAL_MASS_SPRING.substepSec);
        stepSpring(spChat.current, chatCfg.k, chatCfg.c, dt);
        stepSpring(spDoc.current, docCfg.k, docCfg.c, dt);
        rem -= dt;
      }

      const doneC =
        Math.abs(spChat.current.x - spChat.current.target) < 0.0008 &&
        Math.abs(spChat.current.v) < 0.005;
      const doneD =
        Math.abs(spDoc.current.x - spDoc.current.target) < 0.0008 &&
        Math.abs(spDoc.current.v) < 0.005;

      if (doneC) {
        spChat.current.x = spChat.current.target;
        spChat.current.v = 0;
      }
      if (doneD) {
        spDoc.current.x = spDoc.current.target;
        spDoc.current.v = 0;
      }

      renderRef.current();

      if (doneC && doneD) {
        rafRef.current = null;
        lastTimeRef.current = 0;
        return;
      }
      rafRef.current = requestAnimationFrame(tick);
    };

    if (rafRef.current === null) {
      lastTimeRef.current = 0;
      rafRef.current = requestAnimationFrame(tick);
    }
  }, [isOpen]);

  return {
    stageRef,
    setStageRef,
    drawerRef,
    chatRef,
    docRef,
    dividerRef,
    chatScrimRef,
    docScrimRef,
  };
}
