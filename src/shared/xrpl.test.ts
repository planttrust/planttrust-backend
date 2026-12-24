import { RippledError, TimeoutError } from 'xrpl';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  closeXrplConnection,
  prepareAnchorTx,
  resolveOutcome,
  submitPrepared,
  verifiedAnchorExpiryStart,
  xrplClient,
} from './xrpl';

const mock = vi.hoisted(() => ({
  connect: vi.fn(),
  disconnect: vi.fn(),
  request: vi.fn(),
  serverState: vi.fn(),
  submit: vi.fn(),
  tx: vi.fn(),
  autofill: vi.fn(),
  sign: vi.fn(),
  fromSeed: vi.fn(),
  constructor: vi.fn(),
  env: {
    XRPL_NETWORK_URL: 'wss://s.altnet.rippletest.net:51233',
    XRPL_WALLET_SEED: 'sFAKE',
    XRPL_RECONCILIATION_URL: undefined as string | undefined,
  },
  fallback: {
    connect: vi.fn(),
    disconnect: vi.fn(),
    request: vi.fn(),
    serverState: vi.fn(),
    tx: vi.fn(),
    autofill: vi.fn(),
  },
}));

const fallbackUrl = 'wss://clio.altnet.rippletest.net:51233/';

vi.mock('../config/env', () => ({ env: mock.env }));

vi.mock('xrpl', async (importOriginal) => ({
  RippledError: (await importOriginal<typeof import('xrpl')>()).RippledError,
  TimeoutError: (await importOriginal<typeof import('xrpl')>()).TimeoutError,
  Client: class {
    connect: typeof mock.connect;
    disconnect: typeof mock.disconnect;
    request: typeof mock.request;
    autofill: typeof mock.autofill;
    constructor(url: string) {
      mock.constructor(url);
      const endpoint = url === fallbackUrl ? mock.fallback : mock;
      this.connect = endpoint.connect;
      this.disconnect = endpoint.disconnect;
      this.request = endpoint.request;
      this.autofill = endpoint.autofill;
    }
  },
  Wallet: { fromSeed: mock.fromSeed },
}));

const hash = 'a'.repeat(64);
const prepared = {
  txBlob: 'BLOB',
  txHash: 'F'.repeat(64),
  lastLedgerSequence: 104,
  sequence: 8,
  account: 'rTEST',
  hash,
  searchFromLedger: 100,
};
const memo = {
  Memo: {
    MemoType: '706C616E7474727573742F61756469742D68617368',
    MemoData: '61'.repeat(64),
  },
};
const transaction = { Account: prepared.account, TransactionType: 'AccountSet', Memos: [memo] };
const lookup = { command: 'tx', transaction: prepared.txHash, min_ledger: 100, max_ledger: 104 };
const closeTime = '2026-01-01T00:00:00Z';

function validated(overrides: Record<string, unknown> = {}) {
  return {
    result: {
      validated: true,
      hash: prepared.txHash,
      ledger_index: 101,
      close_time_iso: closeTime,
      tx_json: transaction,
      meta: { TransactionResult: 'tesSUCCESS' },
      ...overrides,
    },
  };
}

function serverState(networkId: number | undefined = 1, ledger = 100) {
  return { result: { state: { network_id: networkId, validated_ledger: { seq: ledger } } } };
}

function notFound(searchedAll: boolean, request = lookup) {
  return new RippledError('txnNotFound', {
    error: 'txnNotFound',
    searched_all: searchedAll,
    request,
  });
}

beforeEach(() => {
  vi.resetAllMocks();
  mock.env.XRPL_RECONCILIATION_URL = undefined;
  mock.fallback.connect.mockResolvedValue(undefined);
  mock.fallback.disconnect.mockResolvedValue(undefined);
  mock.fallback.serverState.mockResolvedValue(serverState(1, 105));
  mock.fallback.tx.mockResolvedValue(validated());
  mock.fallback.request.mockImplementation(
    async (request: { command: string; ledger_index?: string }) => {
      if (request.command === 'server_state' && request.ledger_index === 'current')
        return mock.fallback.serverState();
      if (request.command === 'tx') return mock.fallback.tx();
      throw new Error('Unexpected Clio command');
    },
  );
  mock.connect.mockResolvedValue(undefined);
  mock.disconnect.mockResolvedValue(undefined);
  mock.serverState.mockResolvedValue(serverState());
  mock.submit.mockResolvedValue({ result: { engine_result: 'tesSUCCESS' } });
  mock.tx.mockResolvedValue(validated());
  mock.request.mockImplementation(async (request: { command: string }) => {
    switch (request.command) {
      case 'server_state':
        return mock.serverState();
      case 'submit':
        return mock.submit();
      case 'tx':
        return mock.tx();
      default:
        throw new Error(`Unexpected XRPL command: ${request.command}`);
    }
  });
  mock.autofill.mockImplementation(async (tx: object) => ({
    ...tx,
    Fee: '12',
    Sequence: prepared.sequence,
    LastLedgerSequence: 120,
  }));
  mock.fromSeed.mockReturnValue({ classicAddress: prepared.account, sign: mock.sign });
  mock.sign.mockReturnValue({ tx_blob: prepared.txBlob, hash: prepared.txHash });
});

afterEach(async () => {
  await closeXrplConnection();
});

describe('XRPL anchoring client', () => {
  it('prepares and signs AccountSet with the exact memo and bounded expiry', async () => {
    await expect(prepareAnchorTx(hash)).resolves.toEqual(prepared);
    expect(mock.autofill).toHaveBeenCalledWith(transaction);
    expect(mock.sign).toHaveBeenCalledWith({
      ...transaction,
      Fee: '12',
      Sequence: prepared.sequence,
      LastLedgerSequence: prepared.lastLedgerSequence,
    });
    expect(mock.submit).not.toHaveBeenCalled();
  });

  it('rejects invalid hash without connecting', async () => {
    await expect(prepareAnchorTx('A'.repeat(64))).rejects.toThrow(/lowercase SHA-256/);
    expect(mock.connect).not.toHaveBeenCalled();
  });

  it.each([{}, { network_id: 0 }])(
    'rejects missing or wrong Testnet identity (%j)',
    async (state) => {
      mock.serverState.mockResolvedValue({ result: { state } });
      await expect(prepareAnchorTx(hash)).rejects.toThrow(/identity verification/);
      expect(mock.disconnect).toHaveBeenCalledTimes(1);
      expect(mock.fromSeed).not.toHaveBeenCalled();
      expect(mock.sign).not.toHaveBeenCalled();
    },
  );

  it('retries after rejected initialization', async () => {
    mock.serverState.mockRejectedValueOnce(new Error('offline'));
    await expect(prepareAnchorTx(hash)).rejects.toThrow(/identity verification/);
    await expect(prepareAnchorTx(hash)).resolves.toEqual(prepared);
    expect(mock.constructor).toHaveBeenCalledTimes(2);
    expect(mock.disconnect).toHaveBeenCalledTimes(1);
  });

  it('cleans up a failed connection once', async () => {
    mock.connect.mockRejectedValueOnce(new Error('offline'));
    await expect(prepareAnchorTx(hash)).rejects.toThrow(/identity verification/);
    await expect(closeXrplConnection()).resolves.toBeUndefined();
    expect(mock.disconnect).toHaveBeenCalledTimes(1);
  });

  it('shares initialization across concurrent lookups', async () => {
    await Promise.all([resolveOutcome(prepared), resolveOutcome(prepared)]);
    expect(mock.connect).toHaveBeenCalledTimes(1);
    expect(mock.fromSeed).toHaveBeenCalledTimes(1);
    expect(mock.tx).toHaveBeenCalledTimes(2);
  });

  it('disconnects an initialization that finishes after close and reconnects next time', async () => {
    let finishConnect!: () => void;
    mock.connect.mockReturnValueOnce(
      new Promise<void>((resolve) => {
        finishConnect = resolve;
      }),
    );
    const attempt = prepareAnchorTx(hash);
    const rejection = expect(attempt).rejects.toThrow(/connection was closed/);
    const closing = closeXrplConnection();
    finishConnect();
    await rejection;
    await closing;
    expect(mock.disconnect).toHaveBeenCalledTimes(1);
    expect(mock.sign).not.toHaveBeenCalled();
    await expect(prepareAnchorTx(hash)).resolves.toEqual(prepared);
    expect(mock.connect).toHaveBeenCalledTimes(2);
  });

  it.each(['1001', '-1', '0.5'])(
    'rejects a fee outside policy before signing (%s)',
    async (fee) => {
      mock.autofill.mockResolvedValueOnce({ Fee: fee, Sequence: prepared.sequence });
      await expect(prepareAnchorTx(hash)).rejects.toThrow(/fee/);
      expect(mock.sign).not.toHaveBeenCalled();
    },
  );

  it('requires a usable sequence before signing', async () => {
    mock.autofill.mockResolvedValueOnce({ Fee: '12', Sequence: 0 });
    await expect(prepareAnchorTx(hash)).rejects.toThrow(/sequence/);
    expect(mock.sign).not.toHaveBeenCalled();
  });

  it('submits only the signed blob and makes no validated success claim', async () => {
    await expect(submitPrepared(prepared)).resolves.toEqual({
      status: 'submitted',
      txHash: prepared.txHash,
    });
    expect(mock.request).toHaveBeenLastCalledWith({ command: 'submit', tx_blob: prepared.txBlob });
  });

  it('blocks submission when a cached connection no longer verifies as Testnet', async () => {
    await prepareAnchorTx(hash);
    mock.serverState.mockResolvedValue(serverState(0));
    await expect(submitPrepared(prepared)).rejects.toThrow(/not identified as Testnet/);
    expect(mock.submit).not.toHaveBeenCalled();
    await expect(resolveOutcome(prepared)).resolves.toMatchObject({ status: 'unknown' });
    expect(mock.tx).not.toHaveBeenCalled();
  });

  it('keeps submission timeouts unknown', async () => {
    mock.submit.mockRejectedValue(new Error('timeout'));
    await expect(submitPrepared(prepared)).resolves.toEqual({
      status: 'unknown',
      txHash: prepared.txHash,
    });
  });

  it('recognizes validated success', async () => {
    await expect(resolveOutcome(prepared)).resolves.toEqual({
      status: 'validated-success',
      txHash: prepared.txHash,
      ledgerIndex: 101,
      closeTime,
    });
    expect(mock.request).toHaveBeenLastCalledWith(lookup);
  });

  it('recognizes validated failure', async () => {
    mock.tx.mockResolvedValue(validated({ meta: { TransactionResult: 'tecNO_PERMISSION' } }));
    await expect(resolveOutcome(prepared)).resolves.toEqual({
      status: 'validated-failure',
      txHash: prepared.txHash,
      ledgerIndex: 101,
      result: 'tecNO_PERMISSION',
    });
  });

  it.each([
    { hash: '0'.repeat(64) },
    { tx_json: { ...transaction, Account: 'rOTHER' } },
    { tx_json: { ...transaction, TransactionType: 'Payment' } },
    { tx_json: { ...transaction, Memos: [] } },
    { tx_json: { ...transaction, Memos: [{ Memo: { ...memo.Memo, MemoData: '62'.repeat(64) } }] } },
    { validated: false },
    { ledger_index: undefined },
    { close_time_iso: undefined },
    { meta: undefined },
  ])('keeps mismatched, unvalidated or incomplete results unknown (%#)', async (override) => {
    mock.tx.mockResolvedValue(validated(override));
    await expect(resolveOutcome(prepared)).resolves.toMatchObject({ status: 'unknown' });
  });

  it.each([
    new Error('timeout'),
    new Error('txnNotFound'),
    { data: { error: 'txnNotFound', searched_all: false } },
    { data: { error: 'txnNotFound', searched_all: true } },
  ])('keeps lookup errors unknown without a verified search range (%#)', async (error) => {
    mock.serverState.mockResolvedValue(serverState(1, 105));
    mock.tx.mockRejectedValue(error);
    await expect(resolveOutcome(prepared)).resolves.toMatchObject({ status: 'unknown' });
    expect(mock.tx).toHaveBeenCalledTimes(1);
  });

  it('checks dispatch ownership after Testnet verification and blocks the submit on loss', async () => {
    const checkOwner = vi.fn(async () => {
      expect(mock.request).toHaveBeenLastCalledWith({ command: 'server_state' });
      throw new Error('ownership lost');
    });
    await expect(submitPrepared(prepared, checkOwner)).rejects.toThrow('ownership lost');
    expect(checkOwner).toHaveBeenCalledTimes(1);
    expect(mock.submit).not.toHaveBeenCalled();
  });

  it('classifies expiry only with post-expiry validated progress and complete bounded coverage', async () => {
    mock.serverState.mockResolvedValue(serverState(1, 105));
    mock.tx.mockRejectedValue(
      new RippledError('txnNotFound', {
        error: 'txnNotFound',
        searched_all: true,
        request: lookup,
      }),
    );
    await expect(resolveOutcome(prepared)).resolves.toEqual({
      status: 'expired-not-applied',
      txHash: prepared.txHash,
      lastLedgerSequence: 104,
    });
    expect(mock.request).toHaveBeenLastCalledWith(lookup);
  });

  it.each([
    [104, true, lookup],
    [105, false, lookup],
    [105, true, { ...lookup, min_ledger: 101 }],
    [105, true, { ...lookup, transaction: 'wrong' }],
    [105, true, undefined],
  ])(
    'keeps insufficient authenticated expiry evidence unknown (%#)',
    async (ledger, searchedAll, request) => {
      mock.serverState.mockResolvedValue(serverState(1, ledger));
      mock.tx.mockRejectedValue(
        new RippledError('txnNotFound', {
          error: 'txnNotFound',
          searched_all: searchedAll,
          request,
        }),
      );
      await expect(resolveOutcome(prepared)).resolves.toMatchObject({ status: 'unknown' });
    },
  );

  it('preserves the Sprint 4 NFT stub', async () => {
    await expect(xrplClient.mintNft('test-uri')).rejects.toThrow(/Sprint 4/);
    expect(mock.connect).not.toHaveBeenCalled();
  });
});

describe('lookup-only Clio reconciliation', () => {
  beforeEach(() => {
    mock.env.XRPL_RECONCILIATION_URL = fallbackUrl;
  });

  it('keeps primary validated results on the primary without opening Clio', async () => {
    const source = vi.fn();
    await expect(resolveOutcome(prepared, source)).resolves.toMatchObject({
      status: 'validated-success',
    });
    expect(source.mock.calls).toEqual([['primary']]);
    expect(mock.constructor).toHaveBeenCalledExactlyOnceWith(mock.env.XRPL_NETWORK_URL);
    expect(mock.fallback.request).not.toHaveBeenCalled();
  });

  it('falls back after a primary connection failure without using a wallet on Clio', async () => {
    mock.connect.mockRejectedValueOnce(new Error('disconnected'));
    const source = vi.fn();
    await expect(resolveOutcome(prepared, source)).resolves.toMatchObject({
      status: 'validated-success',
    });
    expect(source.mock.calls).toEqual([['primary'], ['fallback']]);
    expect(mock.fromSeed).not.toHaveBeenCalled();
    expect(mock.fallback.request.mock.calls).toEqual([
      [{ command: 'server_state', ledger_index: 'current' }],
      [lookup],
    ]);
  });

  it('uses Clio after a timed out primary lookup and keeps submission on the primary', async () => {
    mock.tx.mockRejectedValueOnce(new TimeoutError('primary timeout'));
    await expect(resolveOutcome(prepared)).resolves.toMatchObject({ status: 'validated-success' });
    await prepareAnchorTx(hash);
    await submitPrepared(prepared);
    expect(mock.submit).toHaveBeenCalledTimes(1);
    expect(mock.sign).toHaveBeenCalledTimes(1);
    expect(mock.fallback.autofill).not.toHaveBeenCalled();
    expect(mock.fallback.request.mock.calls.map(([request]) => request.command)).toEqual([
      'server_state',
      'tx',
    ]);
  });

  it('uses complete bounded Clio coverage to establish expiry with the original proof', async () => {
    mock.serverState.mockResolvedValue(serverState(1, 105));
    mock.tx.mockRejectedValue(notFound(false));
    mock.fallback.tx.mockRejectedValue(notFound(true));
    const outcome = await resolveOutcome(prepared);
    expect(outcome).toEqual({
      status: 'expired-not-applied',
      txHash: prepared.txHash,
      lastLedgerSequence: 104,
    });
    if (outcome.status !== 'expired-not-applied') throw new Error('Expected expiry');
    expect(verifiedAnchorExpiryStart(outcome)).toBe(100);
  });

  it('does not combine incomplete coverage from both sources', async () => {
    mock.serverState.mockResolvedValue(serverState(1, 105));
    mock.tx.mockRejectedValue(notFound(false));
    mock.fallback.tx.mockRejectedValue(notFound(false));
    await expect(resolveOutcome(prepared)).resolves.toMatchObject({ status: 'unknown' });
  });

  it.each(['connection', 'lookup'])('keeps Clio %s failure unknown', async (at) => {
    mock.tx.mockRejectedValue(new TimeoutError('primary timeout'));
    if (at === 'connection') mock.fallback.connect.mockRejectedValueOnce(new Error('unavailable'));
    else mock.fallback.tx.mockRejectedValue(new TimeoutError('timed out'));
    await expect(resolveOutcome(prepared)).resolves.toMatchObject({ status: 'unknown' });
    expect(mock.submit).not.toHaveBeenCalled();
  });

  it.each([0, '1', undefined])(
    'does not look up on Clio with invalid network identity %s',
    async (networkId) => {
      mock.tx.mockRejectedValue(new Error('unavailable'));
      mock.fallback.serverState.mockResolvedValue({ result: { state: { network_id: networkId } } });
      await expect(resolveOutcome(prepared)).resolves.toMatchObject({ status: 'unknown' });
      expect(mock.fallback.tx).not.toHaveBeenCalled();
    },
  );

  it.each([
    { hash: '0'.repeat(64) },
    { tx_json: { ...transaction, Account: 'rOTHER' } },
    { tx_json: { ...transaction, TransactionType: 'Payment' } },
    { tx_json: { ...transaction, Memos: [] } },
    { close_time_iso: 'invalid' },
    { ledger_index: 105 },
    { meta: {} },
    { validated: false },
  ])('rejects malformed or mismatching Clio evidence %#', async (override) => {
    mock.tx.mockRejectedValue(new Error('unavailable'));
    mock.fallback.tx.mockResolvedValue(validated(override));
    await expect(resolveOutcome(prepared)).resolves.toMatchObject({ status: 'unknown' });
  });

  it('does not use Clio absence to override a primary sighting of the exact transaction', async () => {
    mock.tx.mockResolvedValue(validated({ validated: false }));
    mock.fallback.tx.mockRejectedValue(notFound(true));
    await expect(resolveOutcome(prepared)).resolves.toMatchObject({
      status: 'unknown',
      reason: 'XRPL reconciliation evidence needs further verification',
    });
    expect(mock.fallback.tx).toHaveBeenCalled();
  });

  it('keeps inconsistent validated evidence unresolved even with a successful fallback', async () => {
    mock.tx.mockResolvedValue(validated({ tx_json: { ...transaction, Memos: [] } }));
    await expect(resolveOutcome(prepared)).resolves.toMatchObject({ status: 'unknown' });
    expect(mock.fallback.tx).toHaveBeenCalledTimes(1);
  });

  it.each([
    { ledger: 104, echo: lookup },
    { ledger: 105, echo: { ...lookup, max_ledger: 105 } },
    { ledger: 105, echo: { ...lookup, transaction: 'E'.repeat(64) } },
  ])(
    'requires progress and the full exact range before accepting Clio expiry %#',
    async ({ ledger, echo }) => {
      mock.tx.mockRejectedValue(new Error('unavailable'));
      mock.fallback.serverState.mockResolvedValue(serverState(1, ledger));
      mock.fallback.tx.mockRejectedValue(notFound(true, echo));
      await expect(resolveOutcome(prepared)).resolves.toMatchObject({ status: 'unknown' });
    },
  );

  it('waits for both clients when shutting down and clears their caches', async () => {
    mock.tx.mockRejectedValue(new Error('unavailable'));
    await resolveOutcome(prepared);
    let finish!: () => void;
    mock.fallback.disconnect.mockReturnValueOnce(
      new Promise<void>((resolve) => {
        finish = resolve;
      }),
    );
    const closed = vi.fn();
    const closing = closeXrplConnection().then(closed);
    await vi.waitFor(() => expect(mock.fallback.disconnect).toHaveBeenCalledTimes(1));
    expect(mock.disconnect).toHaveBeenCalledTimes(1);
    expect(closed).not.toHaveBeenCalled();
    finish();
    await closing;
    await resolveOutcome(prepared);
    expect(mock.connect).toHaveBeenCalledTimes(2);
    expect(mock.fallback.connect).toHaveBeenCalledTimes(2);
  });

  it('keeps primary-only lookup when Clio is unset', async () => {
    mock.env.XRPL_RECONCILIATION_URL = undefined;
    mock.tx.mockRejectedValue(new Error('unavailable'));
    await expect(resolveOutcome(prepared)).resolves.toMatchObject({ status: 'unknown' });
    expect(mock.constructor).toHaveBeenCalledExactlyOnceWith(mock.env.XRPL_NETWORK_URL);
  });
});
