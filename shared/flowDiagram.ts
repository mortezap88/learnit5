/**
 * Pure, dependency-free parser & layered layout engine for simple arrow flowcharts.
 * Supports:
 * - One-way chains: `A -> B -> C -> D` or `A --> B --> C` or `A → B → C`
 * - Bidirectional edges: `A <-> B`, `A <--> B`, `A ↔ B`
 * - Edge labels: `A -->|label| B`, `A --|label|--> B`, `A <-->|label| B`
 * - Branching & merging DAGs (multiple outgoing/incoming edges)
 * - Backward / cycle / feedback arrows (`D -> A`, `C -> B`) and self-loops (`A -> A`)
 * - Optional Mermaid-compatible node declarations: `A[Label]`, `A(Label)`, `A{Label}`, `A((Label))`
 * - Automatic RTL (`RL`) layout for Persian-dominant charts and `LR` for English charts
 */

export type FlowDirection = 'LR' | 'RL' | 'TD';

export interface FlowNode {
  id: string;
  label: string;
  shape: 'rect' | 'round' | 'diamond';
}

export interface FlowEdge {
  id: string;
  from: string;
  to: string;
  bidirectional: boolean;
  label?: string;
}

export interface ParsedFlowDiagram {
  direction: FlowDirection;
  explicitDirection: boolean;
  isRtl: boolean;
  nodes: FlowNode[];
  edges: FlowEdge[];
}

export interface FlowLayoutNode extends FlowNode {
  rank: number;
  order: number;
  x: number;
  y: number;
  width: number;
  height: number;
  cx: number;
  cy: number;
  lines: string[];
  lineHeight: number;
  isRtl: boolean;
}

export interface FlowLayoutEdge extends FlowEdge {
  path: string;
  arrowStart: boolean;
  arrowEnd: boolean;
  isBackEdge: boolean;
  isSkipEdge: boolean;
  isSelfLoop: boolean;
  labelX?: number;
  labelY?: number;
  labelWidth?: number;
  labelHeight?: number;
}

export interface FlowDiagramLayout {
  direction: FlowDirection;
  isRtl: boolean;
  width: number;
  height: number;
  nodes: FlowLayoutNode[];
  edges: FlowLayoutEdge[];
}

const FLOW_LANG_RE = /^(?:flow|flowchart|diagram|mermaid)(?:\s+.*)?$/i;
const PERSIAN_ARABIC_RE = /[\u0600-\u06FF\u0750-\u077F\u08A0-\u08FF\uFB50-\uFDFF\uFE70-\uFEFF]/;
const LATIN_CHAR_RE = /[A-Za-z]/;

/** Returns true if a fenced code block language tag should be rendered as a flow diagram. */
export function isFlowDiagramLanguage(lang: string): boolean {
  return FLOW_LANG_RE.test(lang.trim());
}

function isRtlText(text: string): boolean {
  let rtl = 0;
  let latin = 0;
  for (const ch of text) {
    if (PERSIAN_ARABIC_RE.test(ch)) rtl += 1;
    else if (LATIN_CHAR_RE.test(ch)) latin += 1;
  }
  return rtl > latin;
}

function stripSurroundingQuotes(s: string): string {
  const t = s.trim();
  if ((t.startsWith('"') && t.endsWith('"')) || (t.startsWith("'") && t.endsWith("'"))) {
    return t.slice(1, -1).trim();
  }
  return t;
}

/** Extracts node id, display label, and shape from tokens like `A[Power IC]`, `B{OK?}`, or plain `آنتن`. */
function parseNodeToken(rawToken: string): FlowNode | null {
  const trimmed = rawToken.trim().replace(/;+$/, '').trim();
  if (!trimmed) return null;

  // Double circle: id((label))
  let m = trimmed.match(/^([^\s[\](){}]+)\(\(([\s\S]+?)\)\)$/);
  if (m) {
    const label = stripSurroundingQuotes(m[2]) || m[1];
    return { id: m[1].trim(), label, shape: 'round' };
  }
  // Stadium / rounded: id([label]) or id(label)
  m = trimmed.match(/^([^\s[\](){}]+)\(\[([\s\S]+?)\]\)$/);
  if (m) {
    const label = stripSurroundingQuotes(m[2]) || m[1];
    return { id: m[1].trim(), label, shape: 'round' };
  }
  m = trimmed.match(/^([^\s[\](){}]+)\(([\s\S]+?)\)$/);
  if (m && m[1].trim()) {
    const label = stripSurroundingQuotes(m[2]) || m[1];
    // Preserve parenthetical phrases inside plain text like `TX (ارسال)` as a single node!
    if (trimmed.includes(' ')) {
      return { id: normalizeNodeKey(trimmed), label: trimmed, shape: 'rect' };
    }
    return { id: m[1].trim(), label, shape: 'round' };
  }
  // Diamond: id{label}
  m = trimmed.match(/^([^\s[\](){}]+)\{([\s\S]+?)\}$/);
  if (m) {
    const label = stripSurroundingQuotes(m[2]) || m[1];
    return { id: m[1].trim(), label, shape: 'diamond' };
  }
  // Rect: id[label]
  m = trimmed.match(/^([^\s[\](){}]+)\[([\s\S]+?)\]$/);
  if (m) {
    const label = stripSurroundingQuotes(m[2]) || m[1];
    return { id: m[1].trim(), label, shape: 'rect' };
  }

  // Plain label/id
  return { id: normalizeNodeKey(trimmed), label: stripSurroundingQuotes(trimmed), shape: 'rect' };
}

function normalizeNodeKey(raw: string): string {
  return raw.trim().replace(/\s+/g, ' ');
}

interface ChainSegment {
  nodeText: string;
  connector?: {
    bidirectional: boolean;
    label?: string;
  };
}

// Matches edge connectors in priority order (bidirectional & labeled before simple arrows):
// Examples: `<-->|I2C|`, `<--> |I2C|`, `--|CLK|-->`, `-->|yes|`, `-> |label|`, `-- text -->`, `<->`, `↔`, `-->`, `->`, `→`, `==>`
const CONNECTOR_RE =
  /(?:<[-=]{1,2}\s*\|([^|\n]+)\|\s*[-=]{1,2}>|<[-=]{1,2}>\s*\|([^|\n]+)\||<[-=]{1,2}>|<=>|↔|[-=]{1,2}\s*\|([^|\n]+)\|\s*[-=]{0,2}>|[-=]{1,2}>\s*\|([^|\n]+)\||→\s*\|([^|\n]+)\||--\s+([^|\n<>=-]+?)\s+-->|-->|->|==>|[=]->|→|⇒)/g;

/** Splits a single statement line like `A -->|go| B <-> C` or continuation `-> |go| B` into alternating node + connector segments. */
function tokenizeChainLine(line: string): ChainSegment[] {
  const segments: ChainSegment[] = [];
  CONNECTOR_RE.lastIndex = 0;

  let lastIndex = 0;
  let match: RegExpExecArray | null;

  while ((match = CONNECTOR_RE.exec(line)) !== null) {
    const before = line.slice(lastIndex, match.index).trim();
    const token = match[0];
    const bidirectional =
      token.startsWith('<') || token === '↔' || token.startsWith('<=>');
    const rawLabel = match[1] ?? match[2] ?? match[3] ?? match[4] ?? match[5] ?? match[6];
    const label = rawLabel ? stripSurroundingQuotes(rawLabel) : undefined;

    segments.push({
      nodeText: before,
      connector: {
        bidirectional,
        ...(label ? { label } : {}),
      },
    });
    lastIndex = match.index + token.length;
  }

  const tail = line.slice(lastIndex).trim();
  if (segments.length === 0) {
    return tail ? [{ nodeText: tail }] : [];
  }
  segments.push({ nodeText: tail });
  return segments;
}

/**
 * Parses a `flow` / `diagram` / `flowchart` / `mermaid` fenced block into a normalized directed graph.
 * Supports single-line chains, multi-line arrow continuations (`A\n-> |label| B\n-> C`), branching,
 * cycles, bidirectional edges, and Mermaid shapes/direction headers.
 * Never throws; returns `null` when fewer than 1 valid edge can be parsed.
 */
export function parseFlowDiagram(source: string): ParsedFlowDiagram | null {
  const rawLines = (source ?? '').split(/\r?\n/);
  let explicitDirection = false;
  let requestedDirection: FlowDirection | null = null;

  const nodeMap = new Map<string, FlowNode>();
  const rawEdges: FlowEdge[] = [];

  const registerNode = (node: FlowNode): FlowNode => {
    const existing = nodeMap.get(node.id);
    if (!existing) {
      nodeMap.set(node.id, node);
      return node;
    }
    // Upgrade label/shape if a richer declaration appeared later (e.g. `A` then `A[Power IC]`)
    if (existing.label === existing.id && node.label !== node.id) {
      existing.label = node.label;
    }
    if (existing.shape === 'rect' && node.shape !== 'rect') {
      existing.shape = node.shape;
    }
    return existing;
  };

  let lastNode: FlowNode | null = null;
  let pendingConnector: { bidirectional: boolean; label?: string } | null = null;

  for (const rawLine of rawLines) {
    const line = rawLine.trim();
    if (!line || line.startsWith('//') || line.startsWith('%%') || line.startsWith('#')) {
      continue;
    }

    // Ignore Mermaid styling directives gracefully
    if (/^(?:style|classDef|class|linkStyle|subgraph|end|click)\b/i.test(line)) {
      continue;
    }

    // Direction header: `direction: LR`, `flowchart TD`, `graph RL`, etc.
    const dirMatch = line.match(/^(?:direction\s*[:=]\s*|flowchart\s+|graph\s+)(LR|RL|TD|TB|BT)\b/i);
    if (dirMatch) {
      const code = dirMatch[1].toUpperCase();
      requestedDirection = code === 'RL' ? 'RL' : code === 'TD' || code === 'TB' || code === 'BT' ? 'TD' : 'LR';
      explicitDirection = true;
      continue;
    }

    const segments = tokenizeChainLine(line);
    if (segments.length === 1 && !segments[0].connector) {
      // Standalone node declaration like `A[Modem]` or first line of a multi-line chain (`پردازنده`)
      const parsed = parseNodeToken(segments[0].nodeText);
      if (parsed && parsed.label && parsed.id) {
        const registered = registerNode(parsed);
        if (lastNode && pendingConnector) {
          rawEdges.push({
            id: `e_${rawEdges.length}`,
            from: lastNode.id,
            to: registered.id,
            bidirectional: pendingConnector.bidirectional,
            ...(pendingConnector.label ? { label: pendingConnector.label } : {}),
          });
          pendingConnector = null;
        }
        lastNode = registered;
      }
      continue;
    }

    // Handle multi-line chain segments, including lines starting with `-> ...` (empty left node)
    // and lines ending with a dangling `->` (empty right node).
    let currentLeft: FlowNode | null = lastNode;

    for (let i = 0; i < segments.length - 1; i += 1) {
      const leftRaw = segments[i].nodeText;
      const rightRaw = segments[i + 1].nodeText;
      const conn = segments[i].connector;
      if (!conn) continue;

      let from: FlowNode | null = null;
      if (leftRaw) {
        const leftNode = parseNodeToken(leftRaw);
        if (leftNode) from = registerNode(leftNode);
      } else if (currentLeft) {
        from = currentLeft;
      }

      if (!from) {
        pendingConnector = null;
        continue;
      }

      if (!rightRaw) {
        // Trailing arrow on line (e.g. `A ->`) connects to next standalone line
        lastNode = from;
        pendingConnector = conn;
        continue;
      }

      const rightNode = parseNodeToken(rightRaw);
      if (!rightNode) continue;
      const to = registerNode(rightNode);

      rawEdges.push({
        id: `e_${rawEdges.length}`,
        from: from.id,
        to: to.id,
        bidirectional: conn.bidirectional,
        ...(conn.label ? { label: conn.label } : {}),
      });
      pendingConnector = null;
      currentLeft = to;
      lastNode = to;
    }
  }

  if (nodeMap.size === 0 || rawEdges.length === 0) {
    return null;
  }

  // Merge exact reciprocal unlabeled edges (`A -> B` + `B -> A`) into one crisp `A <-> B` edge
  const edges: FlowEdge[] = [];
  const consumed = new Set<number>();

  for (let i = 0; i < rawEdges.length; i += 1) {
    if (consumed.has(i)) continue;
    const e = rawEdges[i];
    if (!e.bidirectional && e.from !== e.to) {
      const reverseIdx = rawEdges.findIndex(
        (cand, idx) =>
          idx > i &&
          !consumed.has(idx) &&
          !cand.bidirectional &&
          cand.from === e.to &&
          cand.to === e.from &&
          (!e.label && !cand.label ? true : e.label === cand.label),
      );
      if (reverseIdx >= 0) {
        consumed.add(reverseIdx);
        edges.push({
          ...e,
          bidirectional: true,
        });
        continue;
      }
    }
    edges.push(e);
  }

  const nodes = Array.from(nodeMap.values());
  const allText = nodes.map((n) => n.label).join(' ');
  const isRtl = isRtlText(allText);

  let direction: FlowDirection = requestedDirection ?? (isRtl ? 'RL' : 'LR');
  const maxLabelChars = edges.reduce((max, e) => Math.max(max, e.label?.length ?? 0), 0);
  // Automatically stack vertically for longer chains or rich edge labels so text never cramps sideways
  if (
    !explicitDirection &&
    (nodes.length >= 6 || maxLabelChars >= 18 || (nodes.length >= 4 && maxLabelChars >= 10))
  ) {
    direction = 'TD';
  }

  return {
    direction,
    explicitDirection,
    isRtl,
    nodes,
    edges,
  };
}

/** Deterministic script-aware width estimator (in SVG px at ~13px font size). */
function estimateVisualTextWidth(text: string, fontSize = 13): number {
  let units = 0;
  for (const ch of text) {
    if (ch === ' ') units += 0.34;
    else if (PERSIAN_ARABIC_RE.test(ch)) units += 0.62;
    else if (/[MW@%#]/.test(ch)) units += 0.85;
    else if (/[A-Z]/.test(ch)) units += 0.68;
    else if (/[ilI1.,:;|!']/.test(ch)) units += 0.32;
    else units += 0.56;
  }
  return units * fontSize;
}

function wrapNodeLabel(label: string, maxChars = 22): string[] {
  const clean = label.trim().replace(/\s+/g, ' ');
  if (clean.length <= maxChars) return [clean];

  const words = clean.split(' ');
  const lines: string[] = [];
  let current = '';

  for (const word of words) {
    if (!current) {
      current = word;
    } else if (current.length + 1 + word.length <= maxChars) {
      current += ` ${word}`;
    } else {
      lines.push(current);
      current = word;
    }
  }
  if (current) lines.push(current);
  return lines.slice(0, 3);
}

/**
 * Assigns topological ranks while ignoring cycle-closing back-edges detected via DFS,
 * so chains (`A -> B -> C -> D -> A`) always lay out cleanly forward instead of infinite looping.
 */
function assignRanks(nodes: FlowNode[], edges: FlowEdge[]): Map<string, number> {
  const adj = new Map<string, string[]>();
  const inDegree = new Map<string, number>();

  for (const n of nodes) {
    adj.set(n.id, []);
    inDegree.set(n.id, 0);
  }
  for (const e of edges) {
    if (e.from === e.to) continue;
    adj.get(e.from)?.push(e.to);
    inDegree.set(e.to, (inDegree.get(e.to) ?? 0) + 1);
  }

  // Pick roots in declaration order (zero in-degree first, falling back to first node for pure cycles)
  const roots = nodes.filter((n) => (inDegree.get(n.id) ?? 0) === 0).map((n) => n.id);
  const startOrder = roots.length > 0 ? [...roots, ...nodes.map((n) => n.id)] : nodes.map((n) => n.id);

  // DFS to identify cycle-forming back-edges
  const state = new Map<string, 0 | 1 | 2>(); // 0=unvisited, 1=visiting, 2=done
  const backEdgePairs = new Set<string>();

  const dfs = (u: string) => {
    state.set(u, 1);
    for (const v of adj.get(u) ?? []) {
      const st = state.get(v) ?? 0;
      if (st === 1) {
        backEdgePairs.add(`${u}::${v}`);
      } else if (st === 0) {
        dfs(v);
      }
    }
    state.set(u, 2);
  };

  for (const id of startOrder) {
    if ((state.get(id) ?? 0) === 0) dfs(id);
  }

  // Build DAG forward adjacency (skipping detected back-edges)
  const dagAdj = new Map<string, string[]>();
  const dagIn = new Map<string, number>();
  for (const n of nodes) {
    dagAdj.set(n.id, []);
    dagIn.set(n.id, 0);
  }
  for (const e of edges) {
    if (e.from === e.to) continue;
    if (backEdgePairs.has(`${e.from}::${e.to}`)) continue;
    dagAdj.get(e.from)?.push(e.to);
    dagIn.set(e.to, (dagIn.get(e.to) ?? 0) + 1);
  }

  // Longest-path topological ranking
  const rank = new Map<string, number>();
  const queue: string[] = [];
  for (const n of nodes) {
    rank.set(n.id, 0);
    if ((dagIn.get(n.id) ?? 0) === 0) queue.push(n.id);
  }

  while (queue.length > 0) {
    const u = queue.shift()!;
    const uRank = rank.get(u) ?? 0;
    for (const v of dagAdj.get(u) ?? []) {
      if ((rank.get(v) ?? 0) < uRank + 1) {
        rank.set(v, uRank + 1);
      }
      const nextIn = (dagIn.get(v) ?? 1) - 1;
      dagIn.set(v, nextIn);
      if (nextIn === 0) queue.push(v);
    }
  }

  return rank;
}

/** Computes crisp, non-overlapping SVG coordinates for nodes, forward arrows, return loops, and labels. */
export function layoutFlowDiagram(parsed: ParsedFlowDiagram): FlowDiagramLayout {
  const { nodes, edges, direction, isRtl } = parsed;
  const ranks = assignRanks(nodes, edges);

  const NODE_PAD_X = 14;
  const NODE_PAD_Y = 10;
  const LINE_HEIGHT = 18;
  const FONT_SIZE = 13;
  const MIN_NODE_W = 76;
  const MIN_NODE_H = 42;
  const maxForwardLabelW = edges.reduce((max, e) => {
    if (!e.label || e.from === e.to) return max;
    const w = Math.ceil(estimateVisualTextWidth(e.label, 11) + 14);
    return Math.max(max, w);
  }, 0);
  const H_GAP =
    direction === 'TD'
      ? 56
      : maxForwardLabelW > 0
        ? Math.min(148, Math.max(60, maxForwardLabelW + 38))
        : 44;
  const V_GAP = edges.some((e) => e.label) ? 50 : 38;
  const PARALLEL_GAP = 30;

  const layers = new Map<number, FlowNode[]>();
  let maxRank = 0;
  for (const n of nodes) {
    const r = ranks.get(n.id) ?? 0;
    if (r > maxRank) maxRank = r;
    const list = layers.get(r) ?? [];
    list.push(n);
    layers.set(r, list);
  }

  const measureNode = (n: FlowNode) => {
    const lines = wrapNodeLabel(n.label, direction === 'TD' ? 30 : 20);
    const maxLineW = Math.max(...lines.map((l) => estimateVisualTextWidth(l, FONT_SIZE)), 0);
    const diamondPad = n.shape === 'diamond' ? 20 : 0;
    const width = Math.max(MIN_NODE_W, Math.ceil(maxLineW + NODE_PAD_X * 2 + diamondPad));
    const height = Math.max(MIN_NODE_H, Math.ceil(lines.length * LINE_HEIGHT + NODE_PAD_Y * 2));
    return { lines, width, height };
  };

  const measured = new Map<string, { lines: string[]; width: number; height: number }>();
  for (const n of nodes) {
    measured.set(n.id, measureNode(n));
  }

  const layoutNodeMap = new Map<string, FlowLayoutNode>();
  let contentW = 0;
  let contentH = 0;

  if (direction === 'TD') {
    let cursorY = 0;
    const layerWidths: number[] = [];

    for (let r = 0; r <= maxRank; r += 1) {
      const layer = layers.get(r) ?? [];
      const totalW =
        layer.reduce((sum, n) => sum + (measured.get(n.id)?.width ?? MIN_NODE_W), 0) +
        Math.max(0, layer.length - 1) * PARALLEL_GAP;
      layerWidths[r] = totalW;
      if (totalW > contentW) contentW = totalW;
    }

    for (let r = 0; r <= maxRank; r += 1) {
      const layer = layers.get(r) ?? [];
      const maxH = Math.max(...layer.map((n) => measured.get(n.id)?.height ?? MIN_NODE_H), MIN_NODE_H);
      let cursorX = (contentW - layerWidths[r]) / 2;

      layer.forEach((n, order) => {
        const m = measured.get(n.id)!;
        const y = cursorY + (maxH - m.height) / 2;
        layoutNodeMap.set(n.id, {
          ...n,
          rank: r,
          order,
          x: cursorX,
          y,
          width: m.width,
          height: m.height,
          cx: cursorX + m.width / 2,
          cy: y + m.height / 2,
          lines: m.lines,
          lineHeight: LINE_HEIGHT,
          isRtl: isRtlText(n.label),
        });
        cursorX += m.width + PARALLEL_GAP;
      });

      cursorY += maxH + (r < maxRank ? V_GAP : 0);
    }
    contentH = cursorY;
  } else {
    // Horizontal (`LR` or `RL`)
    const layerHeights: number[] = [];
    const layerWidths: number[] = [];

    for (let r = 0; r <= maxRank; r += 1) {
      const layer = layers.get(r) ?? [];
      const maxW = Math.max(...layer.map((n) => measured.get(n.id)?.width ?? MIN_NODE_W), MIN_NODE_W);
      const totalH =
        layer.reduce((sum, n) => sum + (measured.get(n.id)?.height ?? MIN_NODE_H), 0) +
        Math.max(0, layer.length - 1) * PARALLEL_GAP;
      layerWidths[r] = maxW;
      layerHeights[r] = totalH;
      if (totalH > contentH) contentH = totalH;
    }

    const totalRankW =
      layerWidths.reduce((s, w) => s + w, 0) + Math.max(0, maxRank) * H_GAP;
    contentW = totalRankW;

    let cursorX = direction === 'RL' ? totalRankW : 0;
    for (let r = 0; r <= maxRank; r += 1) {
      const layer = layers.get(r) ?? [];
      const colW = layerWidths[r];
      const colStartX = direction === 'RL' ? cursorX - colW : cursorX;
      let cursorY = (contentH - layerHeights[r]) / 2;

      layer.forEach((n, order) => {
        const m = measured.get(n.id)!;
        const x = colStartX + (colW - m.width) / 2;
        layoutNodeMap.set(n.id, {
          ...n,
          rank: r,
          order,
          x,
          y: cursorY,
          width: m.width,
          height: m.height,
          cx: x + m.width / 2,
          cy: cursorY + m.height / 2,
          lines: m.lines,
          lineHeight: LINE_HEIGHT,
          isRtl: isRtlText(n.label),
        });
        cursorY += m.height + PARALLEL_GAP;
      });

      cursorX = direction === 'RL' ? colStartX - H_GAP : colStartX + colW + H_GAP;
    }
  }

  // Classify edges & route paths with extra outer tracks for back-edges, skip-edges, and self-loops
  const layoutEdges: FlowLayoutEdge[] = [];
  let backTrackIdx = 0;
  let skipTrackIdx = 0;
  let selfTrackIdx = 0;

  // Track parallel edges between same unordered node pair (e.g. TX forward + RX reverse)
  const pairCounts = new Map<string, number>();
  const pairSeen = new Map<string, number>();
  for (const e of edges) {
    const key = e.from < e.to ? `${e.from}::${e.to}` : `${e.to}::${e.from}`;
    pairCounts.set(key, (pairCounts.get(key) ?? 0) + 1);
  }

  let padLeft = 24;
  let padRight = 24;
  let padTop = 24;
  let padBottom = 24;

  const tempEdges: Array<FlowLayoutEdge & { labelRaw?: string }> = [];

  for (const e of edges) {
    const from = layoutNodeMap.get(e.from);
    const to = layoutNodeMap.get(e.to);
    if (!from || !to) continue;

    const isSelfLoop = from.id === to.id;
    const isBackEdge = !isSelfLoop && to.rank < from.rank;
    const isSameRank = !isSelfLoop && to.rank === from.rank;
    const isSkipEdge = !isSelfLoop && to.rank > from.rank + 1;

    const pairKey = e.from < e.to ? `${e.from}::${e.to}` : `${e.to}::${e.from}`;
    const totalForPair = pairCounts.get(pairKey) ?? 1;
    const pairIdx = pairSeen.get(pairKey) ?? 0;
    pairSeen.set(pairKey, pairIdx + 1);
    const hasDistinctParallel = totalForPair > 1 && !isBackEdge;

    let path = '';
    let labelX: number | undefined;
    let labelY: number | undefined;

    if (isSelfLoop) {
      if (direction === 'TD') {
        // Route TD self-loops out to the side so they never collide with incoming vertical arrows
        const loopW = 36 + selfTrackIdx * 22;
        selfTrackIdx += 1;
        const sideRight = !isRtl;
        const isDiamond = from.shape === 'diamond';
        const anchorX = sideRight
          ? from.x + from.width * (isDiamond ? 0.84 : 1)
          : from.x + from.width * (isDiamond ? 0.16 : 0);
        const halfSpread = isDiamond ? from.height * 0.16 : 9;
        const sy = from.cy - halfSpread;
        const ey = from.cy + halfSpread;
        const ctrlX = sideRight ? from.x + from.width + loopW : from.x - loopW;
        path = `M ${anchorX} ${sy} C ${ctrlX} ${sy - 14}, ${ctrlX} ${ey + 14}, ${anchorX} ${ey}`;
        const labelWEst = e.label ? Math.ceil(estimateVisualTextWidth(e.label, 11) + 14) : 0;
        // Place pill center cleanly on the cubic curve apex (x = 0.25*anchorX + 0.75*ctrlX)
        const apexX = 0.25 * anchorX + 0.75 * ctrlX;
        labelX = apexX + (sideRight ? Math.max(4, labelWEst * 0.2) : -Math.max(4, labelWEst * 0.2));
        labelY = from.cy;
        if (sideRight) {
          padRight = Math.max(padRight, ctrlX - contentW + labelWEst * 0.5 + 20);
        } else {
          padLeft = Math.max(padLeft, Math.max(0, -ctrlX) + labelWEst * 0.5 + 20);
        }
      } else {
        const loopH = 26 + selfTrackIdx * 18;
        selfTrackIdx += 1;
        const sx = from.cx - 12;
        const sy = from.y;
        const ex = from.cx + 12;
        const ey = from.y;
        path = `M ${sx} ${sy} C ${sx - 18} ${sy - loopH}, ${ex + 18} ${ey - loopH}, ${ex} ${ey}`;
        labelX = from.cx;
        labelY = sy - loopH * 0.78;
        padTop = Math.max(padTop, loopH + 24);
      }
    } else if (direction === 'TD') {
      if (isBackEdge || isSameRank) {
        const laneOffset = 34 + backTrackIdx * 28;
        backTrackIdx += 1;
        const sideX = isRtl ? Math.min(from.x, to.x) - laneOffset : Math.max(from.x + from.width, to.x + to.width) + laneOffset;
        const sx = isRtl ? from.x : from.x + from.width;
        const sy = from.cy;
        const ex = isRtl ? to.x : to.x + to.width;
        const ey = to.cy;
        const ctrlDir = isRtl ? -1 : 1;
        path = `M ${sx} ${sy} C ${sideX + ctrlDir * 8} ${sy}, ${sideX + ctrlDir * 8} ${ey}, ${ex} ${ey}`;
        labelX = sideX + ctrlDir * 4;
        labelY = (sy + ey) / 2;
        if (isRtl) {
          if (sideX < 0) padLeft = Math.max(padLeft, -sideX + 42);
        } else if (sideX > contentW) {
          padRight = Math.max(padRight, sideX - contentW + 42);
        }
      } else if (isSkipEdge) {
        const laneOffset = 30 + skipTrackIdx * 26;
        skipTrackIdx += 1;
        const sideX = isRtl ? Math.max(from.x + from.width, to.x + to.width) + laneOffset : Math.min(from.x, to.x) - laneOffset;
        const sx = isRtl ? from.x + from.width : from.x;
        const sy = from.cy;
        const ex = isRtl ? to.x + to.width : to.x;
        const ey = to.cy;
        path = `M ${sx} ${sy} C ${sideX} ${sy}, ${sideX} ${ey}, ${ex} ${ey}`;
        labelX = sideX;
        labelY = (sy + ey) / 2;
        if (isRtl) {
          if (sideX > contentW) padRight = Math.max(padRight, sideX - contentW + 42);
        } else if (sideX < 0) {
          padLeft = Math.max(padLeft, -sideX + 42);
        }
      } else {
        const xOff = hasDistinctParallel ? (pairIdx === 0 ? -12 : 12) : 0;
        const sx = from.cx + xOff;
        const sy = from.y + from.height;
        const ex = to.cx + xOff;
        const ey = to.y;
        const midY = (sy + ey) / 2;
        path = `M ${sx} ${sy} C ${sx} ${midY}, ${ex} ${midY}, ${ex} ${ey}`;
        labelX = (sx + ex) / 2;
        labelY = midY;
      }
    } else {
      // Horizontal (`LR` or `RL`)
      const forwardRight = direction === 'LR';
      if (isBackEdge || isSameRank) {
        const drop = 32 + backTrackIdx * 30;
        backTrackIdx += 1;
        const arcY = Math.max(from.y + from.height, to.y + to.height) + drop;
        const sx = from.cx;
        const sy = from.y + from.height;
        const ex = to.cx;
        const ey = to.y + to.height;
        path = `M ${sx} ${sy} C ${sx} ${arcY}, ${ex} ${arcY}, ${ex} ${ey}`;
        labelX = (sx + ex) / 2;
        labelY = 0.25 * sy + 0.75 * arcY - 2;
        padBottom = Math.max(padBottom, arcY - contentH + 34);
      } else if (isSkipEdge) {
        const lift = 30 + skipTrackIdx * 28;
        skipTrackIdx += 1;
        const arcY = Math.min(from.y, to.y) - lift;
        const sx = from.cx;
        const sy = from.y;
        const ex = to.cx;
        const ey = to.y;
        path = `M ${sx} ${sy} C ${sx} ${arcY}, ${ex} ${arcY}, ${ex} ${ey}`;
        labelX = (sx + ex) / 2;
        labelY = 0.25 * sy + 0.75 * arcY + 2;
        padTop = Math.max(padTop, Math.abs(arcY) + 28);
      } else {
        const yOff = hasDistinctParallel ? (pairIdx === 0 ? -9 : 9) : 0;
        const isBranch = Math.abs(from.cy - to.cy) > 12;
        const fanOff = !hasDistinctParallel && isBranch ? (to.cy < from.cy ? -7 : 7) : 0;
        const sx = forwardRight ? from.x + from.width : from.x;
        const sy = from.cy + yOff + fanOff;
        const ex = forwardRight ? to.x : to.x + to.width;
        const ey = to.cy + yOff;
        const midX = (sx + ex) / 2;
        path =
          Math.abs(sy - ey) < 1
            ? `M ${sx} ${sy} L ${ex} ${ey}`
            : `M ${sx} ${sy} C ${midX} ${sy}, ${midX} ${ey}, ${ex} ${ey}`;
        labelX = isBranch ? (0.4 * sx + 0.6 * ex) : midX;
        labelY = isBranch
          ? (0.3 * sy + 0.7 * ey)
          : (sy + ey) / 2 - (hasDistinctParallel ? (pairIdx === 0 ? 4 : -4) : 0);
      }
    }

    const labelW = e.label ? Math.ceil(estimateVisualTextWidth(e.label, 11) + 18) : undefined;
    const labelH = e.label ? 22 : undefined;

    if (e.label && labelX !== undefined && labelY !== undefined && labelW !== undefined && labelH !== undefined) {
      if (labelX - labelW / 2 < -padLeft + 8) padLeft = Math.max(padLeft, labelW / 2 - labelX + 12);
      if (labelX + labelW / 2 > contentW + padRight - 8) padRight = Math.max(padRight, labelX + labelW / 2 - contentW + 12);
      if (labelY - labelH / 2 < -padTop + 8) padTop = Math.max(padTop, labelH / 2 - labelY + 12);
      if (labelY + labelH / 2 > contentH + padBottom - 8) padBottom = Math.max(padBottom, labelY + labelH / 2 - contentH + 12);
    }

    tempEdges.push({
      ...e,
      path,
      arrowStart: e.bidirectional,
      arrowEnd: true,
      isBackEdge: isBackEdge || isSameRank,
      isSkipEdge,
      isSelfLoop,
      ...(e.label && labelX !== undefined && labelY !== undefined
        ? { labelX, labelY, labelWidth: labelW, labelHeight: labelH }
        : {}),
    });
  }

  // Shift all coordinates into positive viewport space using final padding
  const shiftPath = (d: string, dx: number, dy: number): string =>
    d.replace(
      /([MLC])\s*(-?\d+(?:\.\d+)?)\s+(-?\d+(?:\.\d+)?)(?:(?:\s*,\s*|\s+)(-?\d+(?:\.\d+)?)\s+(-?\d+(?:\.\d+)?)(?:\s*,\s*|\s+)(-?\d+(?:\.\d+)?)\s+(-?\d+(?:\.\d+)?))?/g,
      (_m, cmd: string, x1: string, y1: string, x2?: string, y2?: string, x3?: string, y3?: string) => {
        const fx = (v: string) => Number((Number(v) + dx).toFixed(1));
        const fy = (v: string) => Number((Number(v) + dy).toFixed(1));
        if (cmd === 'C' && x2 !== undefined && y2 !== undefined && x3 !== undefined && y3 !== undefined) {
          return `C ${fx(x1)} ${fy(y1)}, ${fx(x2)} ${fy(y2)}, ${fx(x3)} ${fy(y3)}`;
        }
        return `${cmd} ${fx(x1)} ${fy(y1)}`;
      },
    );

  const finalNodes: FlowLayoutNode[] = Array.from(layoutNodeMap.values()).map((n) => ({
    ...n,
    x: Number((n.x + padLeft).toFixed(1)),
    y: Number((n.y + padTop).toFixed(1)),
    cx: Number((n.cx + padLeft).toFixed(1)),
    cy: Number((n.cy + padTop).toFixed(1)),
  }));

  for (const e of tempEdges) {
    layoutEdges.push({
      id: e.id,
      from: e.from,
      to: e.to,
      bidirectional: e.bidirectional,
      ...(e.label ? { label: e.label } : {}),
      path: shiftPath(e.path, padLeft, padTop),
      arrowStart: e.arrowStart,
      arrowEnd: e.arrowEnd,
      isBackEdge: e.isBackEdge,
      isSkipEdge: e.isSkipEdge,
      isSelfLoop: e.isSelfLoop,
      ...(e.labelX !== undefined ? { labelX: Number((e.labelX + padLeft).toFixed(1)) } : {}),
      ...(e.labelY !== undefined ? { labelY: Number((e.labelY + padTop).toFixed(1)) } : {}),
      ...(e.labelWidth !== undefined ? { labelWidth: e.labelWidth } : {}),
      ...(e.labelHeight !== undefined ? { labelHeight: e.labelHeight } : {}),
    });
  }

  return {
    direction,
    isRtl,
    width: Math.ceil(contentW + padLeft + padRight),
    height: Math.ceil(contentH + padTop + padBottom),
    nodes: finalNodes,
    edges: layoutEdges,
  };
}
