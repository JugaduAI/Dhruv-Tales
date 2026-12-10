import test from 'node:test';
import assert from 'node:assert/strict';
import {
  hasOAuthReturnParams,
  isValidStoredInternalRoute,
  resolveInitialInternalRoute,
} from './singleUrlRouting';

test('hasOAuthReturnParams detects PKCE code, implicit tokens, and OAuth errors', () => {
  assert.equal(hasOAuthReturnParams('?code=abc123', ''), true);
  assert.equal(hasOAuthReturnParams('', '#access_token=a&refresh_token=b'), true);
  assert.equal(hasOAuthReturnParams('?error=access_denied', ''), true);
  assert.equal(hasOAuthReturnParams('?q=mahabharat', ''), false);
  assert.equal(hasOAuthReturnParams('', ''), false);
});

test('resolveInitialInternalRoute preserves /auth/callback and routes OAuth returns to /profile without stripping tokens early', () => {
  assert.deepEqual(
    resolveInitialInternalRoute({
      pathname: '/auth/callback',
      search: '?code=xyz',
      hash: '',
    }),
    { initialRoute: '/auth/callback', shouldCleanBrowserUrl: false }
  );

  assert.deepEqual(
    resolveInitialInternalRoute({
      pathname: '/',
      search: '?code=xyz',
      hash: '',
      storedRoute: '/wallet',
    }),
    { initialRoute: '/profile', shouldCleanBrowserUrl: false }
  );
});

test('resolveInitialInternalRoute restores stored tab on / and cleans legacy sub-routes to /', () => {
  assert.deepEqual(
    resolveInitialInternalRoute({
      pathname: '/',
      search: '',
      hash: '',
      storedRoute: '/studio',
    }),
    { initialRoute: '/studio', shouldCleanBrowserUrl: false }
  );

  assert.deepEqual(
    resolveInitialInternalRoute({
      pathname: '/story/mahabharat-1',
      search: '',
      hash: '',
      storedRoute: '/library',
    }),
    { initialRoute: '/story/mahabharat-1', shouldCleanBrowserUrl: true }
  );

  assert.equal(isValidStoredInternalRoute('//evil.com'), false);
  assert.equal(isValidStoredInternalRoute('/auth/callback'), false);
  assert.equal(isValidStoredInternalRoute('/search?q=rama'), true);
});
