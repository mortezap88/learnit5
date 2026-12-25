import React from 'react';
import { detectTextDirection } from '../../shared/learnerLogic';
import { splitBidiRuns } from '../utils/bidi';

/**
 * Renders inline plain text with embedded Latin/technical runs isolated in
 * `<bdi dir="ltr">` when inside RTL prose.
 */
export function renderBidiInline(text: string, baseDir: 'rtl' | 'ltr', keyPrefix = 'b'): React.ReactNode {
  const runs = splitBidiRuns(text, baseDir);
  if (runs.length === 1 && !runs[0].isolateLtr) {
    return runs[0].text;
  }
  return runs.map((run, idx) =>
    run.isolateLtr ? (
      <bdi key={`${keyPrefix}_${idx}`} dir="ltr" className="[unicode-bidi:isolate]">
        {run.text}
      </bdi>
    ) : (
      <React.Fragment key={`${keyPrefix}_${idx}`}>{run.text}</React.Fragment>
    ),
  );
}

interface BidiTextProps {
  text: string;
  as?: 'p' | 'span' | 'div';
  className?: string;
}

/**
 * Direction-aware text element that computes dominant reading direction from the
 * full text (instead of HTML `dir="auto"`, which flips Persian sentences starting
 * with an English acronym like "RF Transceiver" or "Baseband CPU/Modem" to LTR).
 */
export const BidiText: React.FC<BidiTextProps> = ({ text, as = 'p', className = '' }) => {
  const dir = detectTextDirection(text);
  const alignClass = dir === 'rtl' ? 'text-right' : 'text-left';
  const Tag = as;

  return (
    <Tag dir={dir} className={`${alignClass} ${className}`.trim()}>
      {renderBidiInline(text, dir)}
    </Tag>
  );
};
