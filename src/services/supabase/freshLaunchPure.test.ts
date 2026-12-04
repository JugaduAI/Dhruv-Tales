import test from 'node:test';
import assert from 'node:assert/strict';
import {
  DEFAULT_FRESH_RESET_OPTIONS,
  resolveResetCollections,
  validateResetConfirmation,
} from './freshLaunchPure';

test('validateResetConfirmation normalizes case/whitespace and rejects wrong phrases', () => {
  assert.equal(validateResetConfirmation('audit_logs_clear', 'CLEAR'), true);
  assert.equal(validateResetConfirmation('audit_logs_clear', ' clear '), true);
  assert.equal(validateResetConfirmation('audit_logs_clear', 'RESET'), false);
  assert.equal(validateResetConfirmation('fresh_launch_reset', 'RESET'), true);
  assert.equal(validateResetConfirmation('fresh_launch_reset', 'DELETE'), false);
});

test('resolveResetCollections defaults safely without wiping users unless opted in', () => {
  const defaultCols = resolveResetCollections(DEFAULT_FRESH_RESET_OPTIONS, true);
  assert.ok(defaultCols.includes('auditLogs'));
  assert.ok(defaultCols.includes('stories'));
  assert.ok(defaultCols.includes('episodes'));
  assert.ok(defaultCols.includes('wallets'));
  assert.equal(defaultCols.includes('users'), false);

  const withUsers = resolveResetCollections(
    { ...DEFAULT_FRESH_RESET_OPTIONS, clearNonAdminUsers: true },
    true
  );
  assert.ok(withUsers.includes('users'));
});
