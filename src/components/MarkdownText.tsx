import React from 'react';
import { isFlowDiagramLanguage } from '../../shared/flowDiagram';
import { detectTextDirection } from '../../shared/learnerLogic';
import {
  parseMarkdownListBlock,
  parseMarkdownTableBlock,
  type TableAlignment,
} from '../utils/markdown';
import { renderBidiInline } from './BidiText';
import { FlowDiagram } from './FlowDiagram';

const TABLE_ALIGN_CLASS: Record<TableAlignment, string> = {
  start: 'text-start',
  center: 'text-center',
  end: 'text-end',
};

function renderInline(line: string, docDir: 'rtl' | 'ltr'): React.ReactNode[] {
  const tokens: React.ReactNode[] = [];
  const regex = /(\*\*[^*]+\*\*|`[^`]+`)/g;
  let lastIndex = 0;
  let match: RegExpExecArray | null;
  let key = 0;

  while ((match = regex.exec(line)) !== null) {
    if (match.index > lastIndex) {
      tokens.push(
        <React.Fragment key={`t_${key++}`}>
          {renderBidiInline(line.slice(lastIndex, match.index), docDir, `bi_${key}`)}
        </React.Fragment>,
      );
    }
    const part = match[0];
    if (part.startsWith('**') && part.endsWith('**')) {
      tokens.push(
        <strong key={`b_${key++}`} className="font-semibold text-neutral-900 dark:text-neutral-100">
          {renderInline(part.slice(2, -2), docDir)}
        </strong>,
      );
    } else if (part.startsWith('`') && part.endsWith('`')) {
      tokens.push(
        <code
          key={`c_${key++}`}
          dir="ltr"
          className="[unicode-bidi:isolate] font-mono text-[0.86em] px-1 py-0.5 rounded bg-neutral-100 dark:bg-neutral-800 text-neutral-800 dark:text-neutral-200"
        >
          {part.slice(1, -1)}
        </code>,
      );
    }
    lastIndex = regex.lastIndex;
  }
  if (lastIndex < line.length) {
    tokens.push(
      <React.Fragment key={`t_${key++}`}>
        {renderBidiInline(line.slice(lastIndex), docDir, `bi_${key}`)}
      </React.Fragment>,
    );
  }
  return tokens;
}

/**
 * Safe React-based markdown renderer (zero raw HTML injection).
 * Aligns the entire block, including bullet markers, ordered-list numbers, and
 * tables, according to the message's dominant language (RTL vs LTR).
 */
export const MarkdownText: React.FC<{ content: string; className?: string }> = ({
  content,
  className = '',
}) => {
  const docDir = detectTextDirection(content);
  const lines = content.split(/\r?\n/);
  const blocks: React.ReactNode[] = [];
  let i = 0;

  while (i < lines.length) {
    const line = lines[i];

    const fenceMatch = line.trim().match(/^(`{3,}|~{3,})\s*(.*)$/);
    if (fenceMatch) {
      const fenceChar = fenceMatch[1][0];
      const fenceLen = fenceMatch[1].length;
      const fenceLang = (fenceMatch[2] ?? '').trim();
      const closeRe = new RegExp(`^\\${fenceChar}{${fenceLen},}\\s*$`);
      const codeLines: string[] = [];
      let closed = false;
      i += 1;
      while (i < lines.length) {
        if (closeRe.test(lines[i].trim())) {
          closed = true;
          i += 1;
          break;
        }
        codeLines.push(lines[i]);
        i += 1;
      }
      const rawBlock = codeLines.join('\n');
      if (isFlowDiagramLanguage(fenceLang)) {
        blocks.push(
          <FlowDiagram key={`flow_${i}`} source={rawBlock} streaming={!closed} />,
        );
      } else {
        blocks.push(
          <pre
            key={`code_${i}`}
            dir="ltr"
            className="my-3 p-3 rounded-lg border border-neutral-200 bg-neutral-100 text-neutral-900 dark:border-neutral-800 dark:bg-neutral-900 dark:text-neutral-100 font-mono text-xs overflow-x-auto leading-relaxed text-left"
          >
            <code>{rawBlock}</code>
          </pre>,
        );
      }
      continue;
    }

    const parsedTable = parseMarkdownTableBlock(lines, i);
    if (parsedTable) {
      const { headers, rows, alignments, nextIndex } = parsedTable;
      blocks.push(
        <div
          key={`tbl_${i}`}
          dir={docDir}
          className="my-2.5 overflow-x-auto rounded-md"
        >
          <table className="w-full border-collapse border border-neutral-300 dark:border-[#303030] text-[0.92em] tabular-nums">
            <thead>
              <tr className="bg-neutral-100 dark:bg-[#252525]">
                {headers.map((header, colIdx) => (
                  <th
                    key={colIdx}
                    className={`border border-neutral-300 dark:border-[#343434] px-3 py-2 font-semibold text-neutral-900 dark:text-[#f2f2f2] ${TABLE_ALIGN_CLASS[alignments[colIdx] ?? 'start']}`}
                  >
                    {renderInline(header, docDir)}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {rows.map((row, rowIdx) => (
                <tr
                  key={rowIdx}
                  className="odd:bg-transparent even:bg-neutral-50/80 dark:even:bg-white/[0.03]"
                >
                  {headers.map((_, colIdx) => (
                    <td
                      key={colIdx}
                      className={`border border-neutral-200 dark:border-[#2d2d2d] px-3 py-2 align-top leading-relaxed text-neutral-800 dark:text-[#dedede] ${TABLE_ALIGN_CLASS[alignments[colIdx] ?? 'start']}`}
                    >
                      {renderInline(row[colIdx] ?? '', docDir)}
                    </td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>,
      );
      i = nextIndex;
      continue;
    }

    const headingMatch = line.match(/^(#{1,3})\s+(.+)$/);
    if (headingMatch) {
      const level = headingMatch[1].length;
      const cls =
        level === 1
          ? 'text-base font-semibold text-neutral-900 dark:text-neutral-100 mt-4 mb-1.5'
          : level === 2
            ? 'text-sm font-semibold text-neutral-900 dark:text-neutral-100 mt-3.5 mb-1'
            : 'text-sm font-medium text-neutral-800 dark:text-neutral-200 mt-2.5 mb-1';
      blocks.push(
        <h4 key={`h_${i}`} className={cls}>
          {renderInline(headingMatch[2], docDir)}
        </h4>,
      );
      i += 1;
      continue;
    }

    const parsedList = parseMarkdownListBlock(lines, i);
    if (parsedList) {
      const hasContinuations = parsedList.items.some((item) => item.continuations.length > 0);
      const spacingClass = parsedList.loose || hasContinuations ? 'space-y-2.5' : 'space-y-1';
      const listChildren = parsedList.items.map((item, idx) => (
        <li key={idx} className="leading-relaxed">
          <div>{renderInline(item.text, docDir)}</div>
          {item.continuations.map((cont, cIdx) => (
            <div key={cIdx} className="mt-0.5 text-neutral-700 dark:text-neutral-300">
              {renderInline(cont, docDir)}
            </div>
          ))}
        </li>
      ));

      if (parsedList.kind === 'ul') {
        blocks.push(
          <ul
            key={`ul_${i}`}
            dir={docDir}
            className={`my-2.5 ps-6 list-disc ${spacingClass}`}
          >
            {listChildren}
          </ul>,
        );
      } else {
        blocks.push(
          <ol
            key={`ol_${i}`}
            dir={docDir}
            start={parsedList.start !== 1 ? parsedList.start : undefined}
            className={`my-2.5 ps-6 list-decimal ${spacingClass}`}
          >
            {listChildren}
          </ol>,
        );
      }
      i = parsedList.nextIndex;
      continue;
    }

    if (!line.trim()) {
      i += 1;
      continue;
    }

    blocks.push(
      <p key={`p_${i}`} className="my-1 first:mt-0 last:mb-0">
        {renderInline(line, docDir)}
      </p>,
    );
    i += 1;
  }

  return (
    <div
      dir={docDir}
      className={`text-neutral-800 dark:text-neutral-200 ${docDir === 'rtl' ? 'text-right' : 'text-left'} ${className}`}
    >
      {blocks}
    </div>
  );
};
