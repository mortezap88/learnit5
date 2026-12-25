import test from 'node:test';
import assert from 'node:assert/strict';
import {
  isFlowDiagramLanguage,
  layoutFlowDiagram,
  parseFlowDiagram,
  type FlowDiagramLayout,
} from '../shared/flowDiagram';

/** Extracts every numeric (x, y) coordinate pair from an SVG M/L/C path string. */
function extractPathPoints(d: string): Array<{ x: number; y: number }> {
  const nums = d.match(/-?\d+(?:\.\d+)?/g)?.map(Number) ?? [];
  assert.equal(nums.length % 2, 0, `expected even number of coordinates in path: ${d}`);
  const pts: Array<{ x: number; y: number }> = [];
  for (let i = 0; i < nums.length; i += 2) {
    pts.push({ x: nums[i], y: nums[i + 1] });
  }
  return pts;
}

function assertAllPathPointsInViewport(layout: FlowDiagramLayout) {
  for (const edge of layout.edges) {
    const pts = extractPathPoints(edge.path);
    assert.ok(pts.length >= 2, `edge ${edge.id} must have >= 2 points`);
    for (const pt of pts) {
      assert.ok(
        pt.x >= 0 && pt.x <= layout.width,
        `edge ${edge.id} x=${pt.x} out of bounds [0, ${layout.width}] in path "${edge.path}"`,
      );
      assert.ok(
        pt.y >= 0 && pt.y <= layout.height,
        `edge ${edge.id} y=${pt.y} out of bounds [0, ${layout.height}] in path "${edge.path}"`,
      );
    }
  }
}

function assertCubicCurveEndpointMatchesNode(layout: FlowDiagramLayout) {
  // Ensures shiftPath shifted ALL 3 coordinate pairs of every C command (not just the first pair)
  for (const edge of layout.edges) {
    if (!edge.path.includes('C ')) continue;
    const pts = extractPathPoints(edge.path);
    const start = pts[0];
    const end = pts[pts.length - 1];
    const from = layout.nodes.find((n) => n.id === edge.from)!;
    const to = layout.nodes.find((n) => n.id === edge.to)!;

    const onBox = (pt: { x: number; y: number }, n: typeof from) => {
      if (
        Math.abs(pt.x - n.x) < 15 ||
        Math.abs(pt.x - (n.x + n.width)) < 15 ||
        Math.abs(pt.x - n.cx) < 20
      ) {
        return true;
      }
      if (n.shape === 'diamond') {
        const normDist =
          Math.abs(pt.x - n.cx) / (n.width / 2) + Math.abs(pt.y - n.cy) / (n.height / 2);
        return Math.abs(normDist - 1) < 0.05;
      }
      return false;
    };
    const onBoxY = (pt: { x: number; y: number }, n: typeof from) =>
      Math.abs(pt.y - n.y) < 5 ||
      Math.abs(pt.y - (n.y + n.height)) < 5 ||
      Math.abs(pt.y - n.cy) < 15;

    assert.ok(
      onBox(start, from) && onBoxY(start, from),
      `edge ${edge.id} start (${start.x},${start.y}) detached from node ${from.id} (${from.x},${from.y},${from.width}x${from.height})`,
    );
    assert.ok(
      onBox(end, to) && onBoxY(end, to),
      `edge ${edge.id} end (${end.x},${end.y}) detached from node ${to.id} (${to.x},${to.y},${to.width}x${to.height})`,
    );
  }
}

test('isFlowDiagramLanguage recognizes supported fence names only', () => {
  assert.equal(isFlowDiagramLanguage('flow'), true);
  assert.equal(isFlowDiagramLanguage('flowchart'), true);
  assert.equal(isFlowDiagramLanguage('diagram'), true);
  assert.equal(isFlowDiagramLanguage('mermaid'), true);
  assert.equal(isFlowDiagramLanguage('FLOW'), true);
  assert.equal(isFlowDiagramLanguage('typescript'), false);
  assert.equal(isFlowDiagramLanguage('json'), false);
  assert.equal(isFlowDiagramLanguage('markdown'), false);
  assert.equal(isFlowDiagramLanguage(''), false);
});

test('parses and lays out simple one-way English chain (A -> B -> C -> D)', () => {
  const parsed = parseFlowDiagram('A -> B -> C -> D');
  assert.ok(parsed);
  assert.equal(parsed.direction, 'LR');
  assert.equal(parsed.isRtl, false);
  assert.equal(parsed.nodes.length, 4);
  assert.equal(parsed.edges.length, 3);
  assert.ok(parsed.edges.every((e) => !e.bidirectional));

  const layout = layoutFlowDiagram(parsed);
  const byId = new Map(layout.nodes.map((n) => [n.id, n]));
  assert.equal(byId.get('A')?.rank, 0);
  assert.equal(byId.get('B')?.rank, 1);
  assert.equal(byId.get('C')?.rank, 2);
  assert.equal(byId.get('D')?.rank, 3);
  assert.ok(byId.get('A')!.x < byId.get('B')!.x);
  assert.ok(byId.get('B')!.x < byId.get('C')!.x);
  assert.ok(byId.get('C')!.x < byId.get('D')!.x);
  assertAllPathPointsInViewport(layout);
});

test('auto-detects RTL direction for Persian signal chain', () => {
  const parsed = parseFlowDiagram('دکل -> آنتن -> مسیر RF -> ترنسیور -> مودم');
  assert.ok(parsed);
  assert.equal(parsed.isRtl, true);
  assert.equal(parsed.direction, 'RL');
  assert.equal(parsed.nodes.length, 5);
  assert.equal(parsed.edges.length, 4);

  const layout = layoutFlowDiagram(parsed);
  const byId = new Map(layout.nodes.map((n) => [n.id, n]));
  assert.ok(byId.get('دکل')!.x > byId.get('آنتن')!.x);
  assert.ok(byId.get('آنتن')!.x > byId.get('مودم')!.x);
  assertAllPathPointsInViewport(layout);
});

test('handles bidirectional edges, merges identical reciprocals, keeps distinct labeled pairs', () => {
  const p1 = parseFlowDiagram('Modem <-->|I2C| BB PMIC');
  assert.ok(p1);
  assert.equal(p1.edges.length, 1);
  assert.equal(p1.edges[0].bidirectional, true);
  assert.equal(p1.edges[0].label, 'I2C');

  const p2 = parseFlowDiagram('A -> B\nB -> A');
  assert.ok(p2);
  assert.equal(p2.edges.length, 1);
  assert.equal(p2.edges[0].bidirectional, true);

  const p3 = parseFlowDiagram('مودم --|TX|--> ترنسیور\nترنسیور --|RX|--> مودم');
  assert.ok(p3);
  assert.equal(p3.edges.length, 2);
  assert.equal(p3.edges[0].label, 'TX');
  assert.equal(p3.edges[1].label, 'RX');
  assert.ok(p3.edges.every((e) => !e.bidirectional));

  const layout = layoutFlowDiagram(p3);
  assertAllPathPointsInViewport(layout);
  assertCubicCurveEndpointMatchesNode(layout);
});

test('detects cycle back-edges and shifts all cubic Bézier points accurately', () => {
  const parsed = parseFlowDiagram(`
Check Power -->|OK| Boot
Check Power -->|Fault| Repair
Repair -->|retest| Check Power
  `);
  assert.ok(parsed);
  const layout = layoutFlowDiagram(parsed);
  const backEdge = layout.edges.find((e) => e.from === 'Repair' && e.to === 'Check Power');
  assert.ok(backEdge);
  assert.equal(backEdge.isBackEdge, true);
  assert.equal(backEdge.label, 'retest');
  const okEdge = layout.edges.find((e) => e.label === 'OK');
  const faultEdge = layout.edges.find((e) => e.label === 'Fault');
  assert.ok(okEdge?.labelY !== undefined && faultEdge?.labelY !== undefined);
  assert.ok(
    Math.abs(faultEdge.labelY - okEdge.labelY) >= 24,
    `expected branch labels OK/Fault separated cleanly, got delta=${Math.abs(faultEdge.labelY - okEdge.labelY)}`,
  );
  assertAllPathPointsInViewport(layout);
  assertCubicCurveEndpointMatchesNode(layout);
});

test('supports branching & merge DAG and Mermaid shapes/direction', () => {
  const parsed = parseFlowDiagram(`
flowchart TD
Start([Power On]) --> A[Check Rail]
Start --> B{Short?}
A --> End((Boot))
B -->|No| End
  `);
  assert.ok(parsed);
  assert.equal(parsed.direction, 'TD');
  assert.equal(parsed.explicitDirection, true);
  const start = parsed.nodes.find((n) => n.id === 'Start');
  const decision = parsed.nodes.find((n) => n.id === 'B');
  const end = parsed.nodes.find((n) => n.id === 'End');
  assert.equal(start?.shape, 'round');
  assert.equal(decision?.shape, 'diamond');
  assert.equal(end?.shape, 'round');

  const layout = layoutFlowDiagram(parsed);
  assertAllPathPointsInViewport(layout);
  assertCubicCurveEndpointMatchesNode(layout);
});

test('supports self-loop edges shifted cleanly inside viewport (side-routed in TD)', () => {
  const parsed = parseFlowDiagram('Retry -->|again| Retry\nRetry -->|done| OK');
  assert.ok(parsed);
  const layout = layoutFlowDiagram(parsed);
  const selfLoop = layout.edges.find((e) => e.from === 'Retry' && e.to === 'Retry');
  assert.ok(selfLoop);
  assert.equal(selfLoop.isSelfLoop, true);
  assertAllPathPointsInViewport(layout);
  assertCubicCurveEndpointMatchesNode(layout);

  const tdParsed = parseFlowDiagram('direction: TD\nStart([Power On]) --> Check{Short?}\nCheck -->|Retry| Check\nCheck -->|No| Ready');
  assert.ok(tdParsed);
  const tdLayout = layoutFlowDiagram(tdParsed);
  const tdLoop = tdLayout.edges.find((e) => e.from === 'Check' && e.to === 'Check');
  const checkNode = tdLayout.nodes.find((n) => n.id === 'Check')!;
  assert.ok(tdLoop?.labelX !== undefined && tdLoop.labelX > checkNode.cx + checkNode.width * 0.4);
  assertAllPathPointsInViewport(tdLayout);
  assertCubicCurveEndpointMatchesNode(tdLayout);
});

test('auto-stacks vertically for 6+ nodes without explicit direction', () => {
  const parsed = parseFlowDiagram('N1 -> N2 -> N3 -> N4 -> N5 -> N6');
  assert.ok(parsed);
  assert.equal(parsed.direction, 'TD');
  const layout = layoutFlowDiagram(parsed);
  assertAllPathPointsInViewport(layout);
});

test('parses multi-line arrow continuations (exact screenshot format) and auto-switches to TD for rich edge labels', () => {
  const earphone = parseFlowDiagram(`
پردازنده
-> |صدای دیجیتال، I2S/TDM| Audio Codec
-> |تبدیل دیجیتال به آنالوگ، DAC| سیگنال آنالوگ
-> کپسول گوش یا هندزفری
  `);
  assert.ok(earphone);
  assert.equal(earphone.nodes.length, 4);
  assert.equal(earphone.edges.length, 3);
  assert.equal(earphone.direction, 'TD');
  assert.equal(earphone.edges[0].from, 'پردازنده');
  assert.equal(earphone.edges[0].to, 'Audio Codec');
  assert.equal(earphone.edges[0].label, 'صدای دیجیتال، I2S/TDM');
  assert.equal(earphone.edges[1].from, 'Audio Codec');
  assert.equal(earphone.edges[1].to, 'سیگنال آنالوگ');
  assert.equal(earphone.edges[1].label, 'تبدیل دیجیتال به آنالوگ، DAC');
  assert.equal(earphone.edges[2].from, 'سیگنال آنالوگ');
  assert.equal(earphone.edges[2].to, 'کپسول گوش یا هندزفری');

  const speaker = parseFlowDiagram(`
پردازنده
-> |صدای دیجیتال، I2S/TDM| Audio Codec
-> |تبدیل دیجیتال به آنالوگ، DAC| سیگنال آنالوگ
-> |تقویت صدا| Smart PA
-> بلندگوی اصلی
  `);
  assert.ok(speaker);
  assert.equal(speaker.nodes.length, 5);
  assert.equal(speaker.edges.length, 4);
  assert.equal(speaker.direction, 'TD');
  const layout = layoutFlowDiagram(speaker);
  assertAllPathPointsInViewport(layout);
  assertCubicCurveEndpointMatchesNode(layout);
});

test('parses dangling trailing arrow lines and spaced Mermaid edge labels', () => {
  const parsed = parseFlowDiagram('Start ->\nMiddle\nMiddle -- power --> End');
  assert.ok(parsed);
  assert.equal(parsed.nodes.length, 3);
  assert.equal(parsed.edges.length, 2);
  assert.equal(parsed.edges[0].from, 'Start');
  assert.equal(parsed.edges[0].to, 'Middle');
  assert.equal(parsed.edges[1].label, 'power');
  const layout = layoutFlowDiagram(parsed);
  assertAllPathPointsInViewport(layout);
});

test('returns null for empty or non-graph input', () => {
  assert.equal(parseFlowDiagram(''), null);
  assert.equal(parseFlowDiagram('   \n// just a comment\n'), null);
  assert.equal(parseFlowDiagram('Just one standalone label'), null);
});
