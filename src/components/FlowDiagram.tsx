import React, { useId, useMemo } from 'react';
import {
  layoutFlowDiagram,
  parseFlowDiagram,
  type FlowLayoutNode,
} from '../../shared/flowDiagram';

interface FlowDiagramProps {
  source: string;
  streaming?: boolean;
  className?: string;
}

function renderNodeShape(node: FlowLayoutNode) {
  const { x, y, width, height, shape } = node;
  if (shape === 'diamond') {
    const cx = x + width / 2;
    const cy = y + height / 2;
    const points = `${cx},${y} ${x + width},${cy} ${cx},${y + height} ${x},${cy}`;
    return (
      <polygon
        points={points}
        strokeWidth={1.25}
        className="fill-white stroke-neutral-300 dark:fill-[#1f1f1f] dark:stroke-neutral-700"
      />
    );
  }
  const rx = shape === 'round' ? height / 2 : 10;
  return (
    <rect
      x={x}
      y={y}
      width={width}
      height={height}
      rx={rx}
      ry={rx}
      strokeWidth={1.25}
      className="fill-white stroke-neutral-300 dark:fill-[#1f1f1f] dark:stroke-neutral-700"
    />
  );
}

/**
 * Crisp, zero-animation monochrome SVG flowchart renderer supporting one-way chains,
 * branching DAGs, bidirectional arrows (`<->`), backward/cycle return loops, edge labels,
 * and automatic Persian (RTL) / English (LTR) direction. Pure React JSX (no raw HTML injection).
 */
export const FlowDiagram: React.FC<FlowDiagramProps> = ({
  source,
  streaming = false,
  className = '',
}) => {
  const rawId = useId();
  const markerPrefix = rawId.replace(/[^a-zA-Z0-9_-]/g, '');

  const layout = useMemo(() => {
    const parsed = parseFlowDiagram(source);
    return parsed ? layoutFlowDiagram(parsed) : null;
  }, [source]);

  if (!layout) {
    if (streaming) {
      return (
        <div
          className={`my-3 px-4 py-3 rounded-xl border border-neutral-200 dark:border-neutral-800 bg-neutral-50/70 dark:bg-[#171717] text-xs text-neutral-500 dark:text-neutral-400 ${className}`}
        >
          Drawing diagram…
        </div>
      );
    }
    return (
      <pre
        dir="ltr"
        className={`my-3 p-3 rounded-lg border border-neutral-200 bg-neutral-100 text-neutral-900 dark:border-neutral-800 dark:bg-neutral-900 dark:text-neutral-100 font-mono text-xs overflow-x-auto leading-relaxed text-left ${className}`}
      >
        <code>{source}</code>
      </pre>
    );
  }

  const endMarkerId = `${markerPrefix}-arrow-end`;
  const startMarkerId = `${markerPrefix}-arrow-start`;
  const backEndMarkerId = `${markerPrefix}-back-end`;
  const backStartMarkerId = `${markerPrefix}-back-start`;

  const ariaSummary = layout.edges
    .map((e) => {
      const fromLabel = layout.nodes.find((n) => n.id === e.from)?.label ?? e.from;
      const toLabel = layout.nodes.find((n) => n.id === e.to)?.label ?? e.to;
      const arrow = e.bidirectional ? '↔' : '→';
      return e.label ? `${fromLabel} ${arrow} (${e.label}) ${toLabel}` : `${fromLabel} ${arrow} ${toLabel}`;
    })
    .join('; ');

  return (
    <div
      data-testid="flow-diagram"
      dir="ltr"
      className={`my-3.5 rounded-xl border border-neutral-200/90 dark:border-neutral-800 bg-neutral-50/75 dark:bg-[#171717] px-4 py-4 overflow-x-auto ${className}`}
    >
      <svg
        role="img"
        aria-label={`Flow diagram: ${ariaSummary}`}
        width={layout.width}
        height={layout.height}
        viewBox={`0 0 ${layout.width} ${layout.height}`}
        className={`block mx-auto select-text ${
          layout.width <= 920 ? 'max-w-full h-auto' : 'max-w-none'
        }`}
      >
        <defs>
          <filter id={`${markerPrefix}-node-shadow`} x="-10%" y="-15%" width="120%" height="140%">
            <feDropShadow dx="0" dy="1" stdDeviation="1.2" floodColor="#000000" floodOpacity="0.06" />
          </filter>
          <marker
            id={endMarkerId}
            viewBox="0 0 10 10"
            refX="8.5"
            refY="5"
            markerWidth="6.5"
            markerHeight="6.5"
            orient="auto"
          >
            <path
              d="M 0 1.2 L 9 5 L 0 8.8 z"
              className="fill-neutral-700 dark:fill-neutral-300"
            />
          </marker>
          <marker
            id={startMarkerId}
            viewBox="0 0 10 10"
            refX="1.5"
            refY="5"
            markerWidth="6.5"
            markerHeight="6.5"
            orient="auto"
          >
            <path
              d="M 10 1.2 L 1 5 L 10 8.8 z"
              className="fill-neutral-700 dark:fill-neutral-300"
            />
          </marker>
          <marker
            id={backEndMarkerId}
            viewBox="0 0 10 10"
            refX="8.5"
            refY="5"
            markerWidth="6"
            markerHeight="6"
            orient="auto"
          >
            <path
              d="M 0 1.4 L 9 5 L 0 8.6 z"
              className="fill-neutral-500 dark:fill-neutral-400"
            />
          </marker>
          <marker
            id={backStartMarkerId}
            viewBox="0 0 10 10"
            refX="1.5"
            refY="5"
            markerWidth="6"
            markerHeight="6"
            orient="auto"
          >
            <path
              d="M 10 1.4 L 1 5 L 10 8.6 z"
              className="fill-neutral-500 dark:fill-neutral-400"
            />
          </marker>
        </defs>

        {/* Edge paths behind nodes */}
        <g>
          {layout.edges.map((edge) => {
            const subtle = edge.isBackEdge || edge.isSelfLoop;
            return (
              <path
                key={edge.id}
                d={edge.path}
                fill="none"
                strokeWidth={subtle ? 1.4 : 1.5}
                strokeLinecap="round"
                strokeLinejoin="round"
                strokeDasharray={subtle ? '5 3.5' : undefined}
                markerEnd={`url(#${subtle ? backEndMarkerId : endMarkerId})`}
                markerStart={
                  edge.arrowStart
                    ? `url(#${subtle ? backStartMarkerId : startMarkerId})`
                    : undefined
                }
                className={
                  subtle
                    ? 'stroke-neutral-500 dark:stroke-neutral-400'
                    : 'stroke-neutral-700 dark:stroke-neutral-300'
                }
              />
            );
          })}
        </g>

        {/* Nodes */}
        <g>
          {layout.nodes.map((node) => {
            const totalTextH = (node.lines.length - 1) * node.lineHeight;
            const startY = node.cy - totalTextH / 2;
            return (
              <g key={node.id} filter={`url(#${markerPrefix}-node-shadow)`}>
                {renderNodeShape(node)}
                {node.lines.map((line, idx) => (
                  <text
                    key={idx}
                    x={node.cx}
                    y={startY + idx * node.lineHeight}
                    textAnchor="middle"
                    dominantBaseline="central"
                    style={{
                      fontSize: '13px',
                      fontWeight: 500,
                      direction: node.isRtl ? 'rtl' : 'ltr',
                      unicodeBidi: 'isolate',
                    }}
                    className="fill-neutral-900 dark:fill-neutral-100"
                  >
                    {line}
                  </text>
                ))}
              </g>
            );
          })}
        </g>

        {/* Edge labels on top so lines never cut through text */}
        <g>
          {layout.edges.map((edge) => {
            if (
              !edge.label ||
              edge.labelX === undefined ||
              edge.labelY === undefined ||
              edge.labelWidth === undefined ||
              edge.labelHeight === undefined
            ) {
              return null;
            }
            const labelRtl = /[\u0600-\u06FF]/.test(edge.label);
            return (
              <g key={`${edge.id}-label`}>
                <rect
                  x={edge.labelX - edge.labelWidth / 2}
                  y={edge.labelY - edge.labelHeight / 2}
                  width={edge.labelWidth}
                  height={edge.labelHeight}
                  rx={11}
                  ry={11}
                  strokeWidth={1}
                  className="fill-neutral-50 stroke-neutral-200 dark:fill-[#1c1c1c] dark:stroke-neutral-700"
                />
                <text
                  x={edge.labelX}
                  y={edge.labelY}
                  textAnchor="middle"
                  dominantBaseline="central"
                  style={{
                    fontSize: '11px',
                    fontWeight: 500,
                    direction: labelRtl ? 'rtl' : 'ltr',
                    unicodeBidi: 'isolate',
                  }}
                  className="fill-neutral-600 dark:fill-neutral-300"
                >
                  {edge.label}
                </text>
              </g>
            );
          })}
        </g>
      </svg>
    </div>
  );
};
