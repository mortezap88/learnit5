import assert from 'node:assert/strict';
import test from 'node:test';
import {
  applyNotebookOperations,
  compactNotebookEditRecordsForMetadata,
  hasRawNotebookBlock,
  parseConversationalNotebookEdits,
  reapplyNotebookEdit,
  revertNotebookEdit,
  stripStreamingNotebookBlock,
} from '../shared/notebookEdit.ts';
import { stripStreamingMetaBlocks } from '../shared/learnerLogic.ts';

test('parseConversationalNotebookEdits parses valid array, single object, unclosed block, and loose JSON', () => {
  const arrayInput = `Okay, I added that note.

\`\`\`mnemos_notebook
[
  {
    "op": "insert_after",
    "anchor": "1. ایمنی باتری",
    "content": "نکته: قبل از کار، سوکت باتری را جدا کنید.",
    "summary": "Added battery safety note"
  }
]
\`\`\``;
  const parsed = parseConversationalNotebookEdits(arrayInput);
  assert.equal(parsed.operations.length, 1);
  assert.equal(parsed.operations[0].op, 'insert_after');
  assert.equal(parsed.operations[0].summary, 'Added battery safety note');
  assert.equal(parsed.cleanText, 'Okay, I added that note.');

  const singleObj = `Done.\n\`\`\`mnemos_notebook\n{"op":"append","content":"Final note","summary":"Appended note"}\n\`\`\``;
  const parsedSingle = parseConversationalNotebookEdits(singleObj);
  assert.equal(parsedSingle.operations.length, 1);
  assert.equal(parsedSingle.operations[0].op, 'append');
  assert.equal(parsedSingle.cleanText, 'Done.');

  const unclosed = `Updating...\n\`\`\`mnemos_notebook\n[{"op":"append","content":"Tail note"}]`;
  const parsedUnclosed = parseConversationalNotebookEdits(unclosed);
  assert.equal(parsedUnclosed.operations.length, 1);
  assert.equal(parsedUnclosed.cleanText, 'Updating...');

  // Loose JSON with raw newline and trailing comma
  const loose = `Saved.\n\`\`\`mnemos_notebook\n[{"op":"append","content":"Line 1\nLine 2",},]\n\`\`\``;
  const parsedLoose = parseConversationalNotebookEdits(loose);
  assert.equal(parsedLoose.operations.length, 1);
  assert.equal(parsedLoose.operations[0].content, 'Line 1\nLine 2');

  // Invalid block is preserved so nothing disappears silently
  const invalid = `Intro\n\`\`\`mnemos_notebook\n{not valid json at all\n\`\`\``;
  const parsedInvalid = parseConversationalNotebookEdits(invalid);
  assert.equal(parsedInvalid.operations.length, 0);
  assert.equal(parsedInvalid.cleanText, invalid);
});

test('stripStreamingNotebookBlock and stripStreamingMetaBlocks remove raw blocks during streaming', () => {
  const partial = 'Adding this right after item 1.\n\n```mnemos_notebook\n[{"op":"insert_after"';
  assert.equal(hasRawNotebookBlock(partial), true);
  assert.equal(stripStreamingNotebookBlock(partial), 'Adding this right after item 1.');
  assert.equal(stripStreamingMetaBlocks(partial), 'Adding this right after item 1.');
});

test('applyNotebookOperations handles insert_after line-snap on numbered Persian list', () => {
  const doc = [
    '۱. قلع بیسموت',
    '۲. فلاکس',
    '۳. نوار کپتون',
  ].join('\n');

  const res = applyNotebookOperations(
    doc,
    'tb_1',
    'فصل ۲',
    [
      {
        op: 'insert_after',
        anchor: '۱. قلع بیسموت',
        content: '→ نکته: باید بعد از باز کردن کامل پاک شود.',
        summary: 'نکته زیر مورد اول',
      },
    ],
    'msg_1',
  );

  assert.equal(res.changed, true);
  assert.equal(res.records.length, 1);
  assert.equal(res.records[0].failed_reason, undefined);
  assert.equal(
    res.nextContent,
    [
      '۱. قلع بیسموت',
      '',
      '→ نکته: باید بعد از باز کردن کامل پاک شود.',
      '',
      '۲. فلاکس',
      '۳. نوار کپتون',
    ].join('\n'),
  );

  // Adjacent list item keeps tight single-newline spacing
  const listRes = applyNotebookOperations(
    '1. First\n2. Second\n3. Third',
    'tb_1',
    'Notes',
    [{ op: 'insert_after', anchor: '1. First', content: '2. Inserted' }],
    'msg_2',
  );
  assert.equal(listRes.nextContent, '1. First\n2. Inserted\n2. Second\n3. Third');
});

test('applyNotebookOperations handles insert_before, replace, delete (clean line removal), and append', () => {
  const doc = 'Heading\nLine A\nLine B\nLine C';

  const beforeRes = applyNotebookOperations(
    doc,
    'tb_1',
    'Notes',
    [{ op: 'insert_before', anchor: 'Line B', content: 'Note before B' }],
    'm1',
  );
  assert.equal(beforeRes.nextContent, 'Heading\nLine A\n\nNote before B\n\nLine B\nLine C');

  const replaceRes = applyNotebookOperations(
    doc,
    'tb_1',
    'Notes',
    [{ op: 'replace', anchor: 'Line B', content: 'Line B (updated)' }],
    'm2',
  );
  assert.equal(replaceRes.nextContent, 'Heading\nLine A\nLine B (updated)\nLine C');

  const deleteRes = applyNotebookOperations(
    doc,
    'tb_1',
    'Notes',
    [{ op: 'delete', anchor: 'Line B' }],
    'm3',
  );
  assert.equal(deleteRes.nextContent, 'Heading\nLine A\nLine C');

  const appendRes = applyNotebookOperations(
    doc,
    'tb_1',
    'Notes',
    [{ op: 'append', content: 'Line D' }],
    'm4',
  );
  assert.equal(appendRes.nextContent, 'Heading\nLine A\nLine B\nLine C\n\nLine D');
});

test('findUniqueRange tolerates Persian/Arabic letter variants, bidi marks, and extra spaces', () => {
  const doc = 'مبحث ۱:\n\u200Fکیفیت  لحیم\u200E\nمبحث ۲:\nتست نهایی';
  const res = applyNotebookOperations(
    doc,
    'tb_1',
    'دفتر',
    [
      {
        op: 'insert_after',
        // Arabic Yeh (ي) and Kaf (ك) with single space and no bidi marks
        anchor: 'كيفيت لحيم',
        content: 'دقت کنید لحیم سرد نشود.',
      },
    ],
    'm_fa',
  );
  assert.equal(res.changed, true);
  assert.equal(res.records[0].failed_reason, undefined);
  assert.ok(res.nextContent.includes('دقت کنید لحیم سرد نشود.'));
  assert.ok(res.nextContent.indexOf('دقت کنید لحیم سرد نشود.') < res.nextContent.indexOf('مبحث ۲:'));
});

test('unique-match guard refuses missing or ambiguous anchors without corrupting content', () => {
  const doc = 'Intro\nSame line\nMiddle\nSame line\nEnd';

  const missing = applyNotebookOperations(
    doc,
    'tb_1',
    'Notes',
    [{ op: 'replace', anchor: 'Does not exist', content: 'X' }],
    'm_miss',
  );
  assert.equal(missing.changed, false);
  assert.equal(missing.nextContent, doc);
  assert.ok(missing.records[0].failed_reason?.includes('Could not find'));

  const ambiguous = applyNotebookOperations(
    doc,
    'tb_1',
    'Notes',
    [{ op: 'replace', anchor: 'Same line', content: 'X' }],
    'm_amb',
  );
  assert.equal(ambiguous.changed, false);
  assert.equal(ambiguous.nextContent, doc);
  assert.ok(ambiguous.records[0].failed_reason?.includes('Multiple matching'));
});

test('revertNotebookEdit and reapplyNotebookEdit handle exact offset, shifted offset via context, and conflicts', () => {
  const doc = 'Section 1\nAnchor line\nSection 2\nFooter';
  const applied = applyNotebookOperations(
    doc,
    'tb_1',
    'Notes',
    [{ op: 'insert_after', anchor: 'Anchor line', content: 'Added clarification' }],
    'm_u',
  );
  const record = applied.records[0];
  assert.equal(applied.changed, true);

  // 1. Exact offset undo + redo
  const undone = revertNotebookEdit(applied.nextContent, record);
  assert.equal(undone.ok, true);
  if (undone.ok) {
    assert.equal(undone.nextContent, doc);
    const redone = reapplyNotebookEdit(undone.nextContent, { ...record, reverted: true });
    assert.equal(redone.ok, true);
    if (redone.ok) assert.equal(redone.nextContent, applied.nextContent);
  }

  // 2. Shifted offset (user added a paragraph at the top later) still undoes cleanly via context
  const shiftedDoc = `New top header\n\n${applied.nextContent}`;
  const undoneShifted = revertNotebookEdit(shiftedDoc, record);
  assert.equal(undoneShifted.ok, true);
  if (undoneShifted.ok) {
    assert.equal(undoneShifted.nextContent, `New top header\n\n${doc}`);
  }

  // 3. Conflict: user manually edited the inserted passage itself -> refuse to overwrite
  const manuallyEdited = applied.nextContent.replace('Added clarification', 'My custom rewritten text');
  const conflict = revertNotebookEdit(manuallyEdited, record);
  assert.equal(conflict.ok, false);
  if (!conflict.ok) assert.ok(conflict.error.includes('modified or removed'));
});

test('compactNotebookEditRecordsForMetadata strips bulky context snippets above budget', () => {
  const huge = 'x'.repeat(10_000);
  const compacted = compactNotebookEditRecordsForMetadata([
    {
      id: 'm1_ne_1',
      textbook_id: 'tb_1',
      textbook_title: 'T',
      op: 'replace',
      summary: 'Large edit',
      before_text: huge,
      after_text: huge,
      start_offset: 0,
      prefix_context: 'before',
      suffix_context: 'after',
    },
  ]);
  assert.equal(compacted[0].prefix_context, undefined);
  assert.equal(compacted[0].suffix_context, undefined);
});
