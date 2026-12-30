import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// env.ts calls `import 'dotenv/config'`, which would load the developer's real .env
// (including a real Testnet wallet seed). Disable it so these tests only see fake values.
vi.mock('dotenv/config', () => ({}));

const DEFAULT_URL = 'wss://s.altnet.rippletest.net:51233';
const FAKE_SEED = 'sFAKE-seed-for-tests-only';
const REJECT_MESSAGE = 'XRPL_NETWORK_URL: must be an XRPL Testnet wss:// URL';

/** Loads env.ts fresh (it validates when imported) with the given XRPL variables. */
async function loadEnv(xrpl: {
  url?: string;
  seed?: string;
  workerEnabled?: string;
  reconciliationUrl?: string;
}) {
  vi.resetModules();
  // `undefined` removes the variable, so "missing" really means missing.
  vi.stubEnv('XRPL_NETWORK_URL', xrpl.url);
  vi.stubEnv('XRPL_WALLET_SEED', xrpl.seed);
  vi.stubEnv('XRPL_WORKER_ENABLED', xrpl.workerEnabled);
  vi.stubEnv('XRPL_RECONCILIATION_URL', xrpl.reconciliationUrl);
  const { env } = await import('./env.js'); // ".js" is required by TypeScript here; Vitest maps it to env.ts
  return env;
}

describe('XRPL environment validation', () => {
  beforeEach(() => {
    vi.resetModules();
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  describe('defaults and optional values', () => {
    it('uses the default Testnet URL when the XRPL variables are missing', async () => {
      const env = await loadEnv({});
      expect(env.XRPL_NETWORK_URL).toBe(DEFAULT_URL);
      expect(env.XRPL_WALLET_SEED).toBeUndefined();
    });

    it('uses the default Testnet URL when XRPL_NETWORK_URL is blank', async () => {
      expect((await loadEnv({ url: '' })).XRPL_NETWORK_URL).toBe(DEFAULT_URL);
      expect((await loadEnv({ url: '   ' })).XRPL_NETWORK_URL).toBe(DEFAULT_URL);
    });

    it('treats a blank XRPL_WALLET_SEED as not configured', async () => {
      expect((await loadEnv({ seed: '' })).XRPL_WALLET_SEED).toBeUndefined();
      expect((await loadEnv({ seed: '   ' })).XRPL_WALLET_SEED).toBeUndefined();
    });

    it('treats a missing XRPL_WALLET_SEED as not configured', async () => {
      expect((await loadEnv({})).XRPL_WALLET_SEED).toBeUndefined();
    });

    it('keeps a configured seed', async () => {
      expect((await loadEnv({ seed: FAKE_SEED })).XRPL_WALLET_SEED).toBe(FAKE_SEED);
    });
  });

  describe('worker opt-in', () => {
    it('defaults to disabled, even with a seed', async () => {
      expect((await loadEnv({ seed: FAKE_SEED })).XRPL_WORKER_ENABLED).toBe(false);
    });

    it.each([
      ['true', true],
      ['false', false],
      ['on', true],
      ['off', false],
    ] as const)(
      'parses %s using the standard boolean convention',
      async (workerEnabled, enabled) => {
        expect((await loadEnv({ workerEnabled })).XRPL_WORKER_ENABLED).toBe(enabled);
      },
    );

    it('rejects invalid boolean values without exposing the seed', async () => {
      const error = await loadEnv({ workerEnabled: 'maybe', seed: FAKE_SEED }).catch(
        (e: unknown) => e as Error,
      );
      expect(error).toBeInstanceOf(Error);
      expect((error as Error).message).toContain('XRPL_WORKER_ENABLED');
      expect((error as Error).message).not.toContain(FAKE_SEED);
    });
  });

  describe('Clio reconciliation URL', () => {
    const address = 'wss://clio.altnet.rippletest.net:51233';
    it.each([undefined, '', '   '])(
      'leaves fallback disabled for %j',
      async (reconciliationUrl) => {
        expect((await loadEnv({ reconciliationUrl })).XRPL_RECONCILIATION_URL).toBeUndefined();
      },
    );
    it.each([address, address + '/'])('accepts %s', async (reconciliationUrl) => {
      expect((await loadEnv({ reconciliationUrl })).XRPL_RECONCILIATION_URL).toBe(
        reconciliationUrl,
      );
    });
    it.each([
      'wss://s1.ripple.com',
      'wss://s.altnet.rippletest.net:51233',
      'wss://clio.altnet.rippletest.net.evil.com:51233',
      'wss://clio.altnet.rippletest.net:443',
      'wss://user@clio.altnet.rippletest.net:51233',
      address + '/proxy',
      address + '?token=test',
      address + '#fragment',
      address + '\n',
    ])('rejects %j', async (reconciliationUrl) => {
      await expect(loadEnv({ reconciliationUrl })).rejects.toThrow(/XRPL_RECONCILIATION_URL/);
    });
  });

  describe('accepted Testnet endpoints', () => {
    it.each([
      ['Ripple Testnet with port 51233', 'wss://s.altnet.rippletest.net:51233'],
      ['XRPL Labs Testnet with its default port', 'wss://testnet.xrpl-labs.com'],
      ['XRPL Labs Testnet with an explicit 443', 'wss://testnet.xrpl-labs.com:443'],
    ])('accepts %s', async (_name, url) => {
      expect((await loadEnv({ url })).XRPL_NETWORK_URL).toBe(url);
    });
  });

  describe('rejected endpoints', () => {
    it.each([
      ['a Mainnet URL', 'wss://s1.ripple.com'],
      ['another Mainnet URL', 'wss://xrplcluster.com'],
      ['a Mainnet URL with the Testnet port', 'wss://s1.ripple.com:51233'],
      ['an incorrect port on the Ripple Testnet host', 'wss://s.altnet.rippletest.net:9999'],
      ['an incorrect port on the XRPL Labs Testnet host', 'wss://testnet.xrpl-labs.com:51233'],
      ['the Ripple Testnet host without its required port', 'wss://s.altnet.rippletest.net'],
      ['a look-alike host (suffix)', 'wss://s.altnet.rippletest.net.evil.com:51233'],
      ['a look-alike host (prefix)', 'wss://evil-s.altnet.rippletest.net:51233'],
      [
        'a host that embeds the Testnet name in the user info',
        'wss://s.altnet.rippletest.net:51233@evil.com',
      ],
      ['a non-secure ws:// URL', 'ws://s.altnet.rippletest.net:51233'],
      ['an https:// URL', 'https://s.altnet.rippletest.net:51233'],
      ['an invalid URL string', 'not a url'],
      ['a bare host name', 's.altnet.rippletest.net:51233'],
      ['an inherited object property name', 'wss://constructor'],
    ])('rejects %s', async (_name, url) => {
      await expect(loadEnv({ url })).rejects.toThrow(REJECT_MESSAGE);
    });

    it('does not put the wallet seed in the error message', async () => {
      const error = await loadEnv({ url: 'wss://s1.ripple.com', seed: FAKE_SEED }).catch(
        (e: unknown) => e as Error,
      );
      expect(error).toBeInstanceOf(Error);
      expect((error as Error).message).not.toContain(FAKE_SEED);
    });
  });
});
