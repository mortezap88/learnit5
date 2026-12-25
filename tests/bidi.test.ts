import assert from 'node:assert/strict';
import test from 'node:test';
import { detectTextDirection } from '../shared/learnerLogic';
import { splitBidiRuns } from '../src/utils/bidi';

test('detectTextDirection detects Persian sentences starting with English acronyms as rtl', () => {
  assert.equal(detectTextDirection('معماری مخابرات موبایل را به چند طبقه تقسیم می‌کنیم؟'), 'rtl');
  assert.equal(detectTextDirection('RF Transceiver چه تبدیلی انجام می‌دهد؟'), 'rtl');
  assert.equal(detectTextDirection('FEM و PA چه تفاوتی دارند؟'), 'rtl');
  assert.equal(
    detectTextDirection(
      'Baseband CPU/Modem سیم‌کارت را می‌خواند، IMEI و رمزگذاری مکالمه را مدیریت می‌کند و بخش آنتن را کنترل می‌کند. BB PMIC آی‌سی تغذیه مودم است، نه خودِ مغز دیجیتال.',
    ),
    'rtl',
  );
  assert.equal(
    detectTextDirection(
      'PA تقویت‌کننده توان سیگنال ارسالی است و یک وظیفه/بخش مشخص است، اما FEM یک ماژول جلویی RF است که بسته به طراحی می‌تواند چند بخش مسیر RF، از جمله PA و سوئیچ‌های آنتن، را در خود یکپارچه کند؛ پس ترکیب دقیقش مدل‌به‌مدل فرق می‌کند.',
    ),
    'rtl',
  );
  assert.equal(detectTextDirection('Baseband CPU/Modem و BB PMIC چه تفاوتی دارند؟'), 'rtl');
  assert.equal(detectTextDirection('RF چیست؟'), 'rtl');
});

test('detectTextDirection keeps genuine English sentences as ltr', () => {
  assert.equal(detectTextDirection('What is the role of Baseband CPU/Modem?'), 'ltr');
  assert.equal(detectTextDirection('Explain what سلف means in LCD circuits'), 'ltr');
  assert.equal(detectTextDirection('The Persian word سلام means hello'), 'ltr');
  assert.equal(detectTextDirection('PA and FEM difference'), 'ltr');
});

test('splitBidiRuns isolates technical English tokens inside RTL prose without swallowing punctuation', () => {
  const runs = splitBidiRuns(
    'Baseband CPU/Modem سیم‌کارت را می‌خواند، IMEI و BB PMIC.',
    'rtl',
  );
  const isolated = runs.filter((r) => r.isolateLtr).map((r) => r.text);
  assert.deepEqual(isolated, ['Baseband CPU/Modem', 'IMEI', 'BB PMIC']);
  assert.equal(runs.map((r) => r.text).join(''), 'Baseband CPU/Modem سیم‌کارت را می‌خواند، IMEI و BB PMIC.');

  const voltageRuns = splitBidiRuns('ولتاژهای ±5V و +4.6V و -2.4V روی خط ELVDD، سالم‌اند.', 'rtl');
  assert.deepEqual(
    voltageRuns.filter((r) => r.isolateLtr).map((r) => r.text),
    ['±5V', '+4.6V', '-2.4V', 'ELVDD'],
  );

  const parenRuns = splitBidiRuns('(Baseband CPU/Modem)، مبدل (RF Transceiver/WTR)، PA، FEM.', 'rtl');
  assert.deepEqual(
    parenRuns.filter((r) => r.isolateLtr).map((r) => r.text),
    ['Baseband CPU/Modem', 'RF Transceiver/WTR', 'PA', 'FEM'],
  );
});

test('splitBidiRuns leaves LTR text untouched', () => {
  const input = 'Baseband CPU/Modem handles SIM and IMEI.';
  assert.deepEqual(splitBidiRuns(input, 'ltr'), [{ text: input, isolateLtr: false }]);
});
