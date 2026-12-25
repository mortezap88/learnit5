import type { LearnerStore } from '../../shared/types';

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Parses and validates a Matn / Mnemos Atelier JSON backup string.
 * Supports both raw LearnerStore objects and `{ store: LearnerStore }` wrappers.
 */
export function parseBackupPayload(rawText: string): LearnerStore {
  const cleaned = rawText.replace(/^\uFEFF/, '').trim();
  if (!cleaned) {
    throw new Error('The selected backup file is empty.');
  }

  const head = cleaned.slice(0, 200).toLowerCase();
  if (head.startsWith('<!doctype html') || head.startsWith('<html')) {
    if (cleaned.toLowerCase().includes('<title>cookie check</title>')) {
      throw new Error(
        'This file is an AI Studio "Cookie check" HTML page, not a JSON backup. Re-export a fresh backup using the updated Export JSON Backup button.',
      );
    }
    throw new Error(
      'This file contains HTML instead of JSON backup data. Please choose a valid Matn JSON backup file.',
    );
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(cleaned);
  } catch {
    throw new Error('Could not parse this file as valid JSON.');
  }

  if (!isRecord(parsed)) {
    throw new Error('Invalid backup format: expected a JSON object.');
  }

  const candidate = isRecord(parsed.store) ? parsed.store : parsed;
  if (!Array.isArray(candidate.state_items) || !Array.isArray(candidate.textbooks)) {
    throw new Error(
      'Invalid backup format: missing required "state_items" or "textbooks" arrays.',
    );
  }

  return candidate as unknown as LearnerStore;
}

export function serializeBackupPayload(store: LearnerStore): string {
  return JSON.stringify(store, null, 2);
}
