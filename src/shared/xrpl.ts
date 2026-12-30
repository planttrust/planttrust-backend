import { Client, RippledError, Wallet, type AccountSet } from 'xrpl';
import { env } from '../config/env';

const TESTNET_NETWORK_ID = 1;
const MEMO_TYPE = Buffer.from('planttrust/audit-hash', 'utf8').toString('hex').toUpperCase();
const MAX_FEE_DROPS = 1000;
const LAST_LEDGER_OFFSET = 4;

export interface PreparedAnchorTx {
  txBlob: string;
  txHash: string;
  lastLedgerSequence: number;
  sequence: number;
  account: string;
  hash: string;
  searchFromLedger: number;
}

export type AnchorOutcome =
  | { status: 'validated-success'; txHash: string; ledgerIndex: number; closeTime: string }
  | { status: 'validated-failure'; txHash: string; ledgerIndex: number; result: string }
  | { status: 'expired-not-applied'; txHash: string; lastLedgerSequence: number }
  | { status: 'unknown'; txHash: string; reason: string };

export type ReconciliationSource = 'primary' | 'fallback';

export interface XrplClient {
  prepareAnchorTx(hash: string): Promise<PreparedAnchorTx>;
  submitPrepared(
    prepared: PreparedAnchorTx,
    beforeSubmit?: () => Promise<void>,
  ): Promise<{ status: 'submitted' | 'unknown'; txHash: string }>;
  resolveOutcome(
    prepared: PreparedAnchorTx,
    onSource?: (source: ReconciliationSource) => void,
  ): Promise<AnchorOutcome>;
  mintNft(metadataUri: string): Promise<{ nftId: string; txHash: string }>;
}

let connectPromise: Promise<{ client: Client; wallet: Wallet }> | undefined;
let reconciliationPromise: Promise<ReconciliationConnection> | undefined;
let connectionGeneration = 0;

interface ReconciliationConnection {
  lookup(prepared: PreparedAnchorTx, request: BoundedLookup): Promise<LookupResult>;
  disconnect(): Promise<void>;
}

async function testnetState(client: Client, clio = false) {
  const { result } = await client.request({
    command: 'server_state',
    ...(clio ? { ledger_index: 'current' } : {}),
  });
  if (result.state.network_id !== TESTNET_NETWORK_ID) {
    throw new Error('XRPL server is not identified as Testnet');
  }
  return result.state;
}

function createTestnetClient(url: string): Client {
  const client = new Client(url, { connectionTimeout: 5000, timeout: 5000 });
  // xrpl.js logs raw server_info errors during connect. Both paths verify identity with server_state.
  client.getServerInfo = () => Promise.resolve();
  return client;
}

async function connected(): Promise<{ client: Client; wallet: Wallet }> {
  const seed = env.XRPL_WALLET_SEED;
  if (!seed) throw new Error('XRPL wallet is not configured');

  if (!connectPromise) {
    const pending = (async () => {
      const client = createTestnetClient(env.XRPL_NETWORK_URL);
      try {
        await client.connect();
        const state = await testnetState(client);
        client.networkID = state.network_id;
        client.buildVersion = state.build_version;
        return { client, wallet: Wallet.fromSeed(seed) };
      } catch {
        try {
          await client.disconnect();
        } catch {
          // Initialization may have opened only a partial connection.
        }
        throw new Error('XRPL Testnet connection or identity verification failed');
      }
    })();
    connectPromise = pending;
    void pending.catch(() => {
      if (connectPromise === pending) connectPromise = undefined;
    });
  }

  const pending = connectPromise;
  const connection = await pending;
  if (connectPromise !== pending) throw new Error('XRPL connection was closed');
  return connection;
}

async function reconciliationConnection(url: string): Promise<ReconciliationConnection> {
  if (!reconciliationPromise) {
    const pending = (async () => {
      const client = createTestnetClient(url);
      try {
        await client.connect();
        return {
          lookup: (prepared: PreparedAnchorTx, request: BoundedLookup) =>
            lookupOutcome(client, prepared, request, true),
          disconnect: () => client.disconnect(),
        };
      } catch {
        try {
          await client.disconnect();
        } catch {
          // A connection may have failed before its socket opened.
        }
        throw new Error('XRPL reconciliation connection failed');
      }
    })();
    reconciliationPromise = pending;
    void pending.catch(() => {
      if (reconciliationPromise === pending) reconciliationPromise = undefined;
    });
  }

  const pending = reconciliationPromise;
  const connection = await pending;
  if (reconciliationPromise !== pending)
    throw new Error('XRPL reconciliation connection was closed');
  return connection;
}

export async function closeXrplConnection(): Promise<void> {
  const primary = connectPromise;
  const fallback = reconciliationPromise;
  connectPromise = undefined;
  reconciliationPromise = undefined;
  connectionGeneration++;
  // Disconnect cancels the SDK's automatic reconnect even when no socket is open.
  const results = await Promise.allSettled([
    primary?.catch(() => undefined).then((connection) => connection?.client.disconnect()),
    fallback?.catch(() => undefined).then((connection) => connection?.disconnect()),
  ]);
  if (results.some((result) => result.status === 'rejected')) {
    throw new Error('XRPL connections did not close cleanly');
  }
}

function utf8Hex(value: string): string {
  return Buffer.from(value, 'utf8').toString('hex').toUpperCase();
}

export async function prepareAnchorTx(hash: string): Promise<PreparedAnchorTx> {
  if (!/^[0-9a-f]{64}$/.test(hash)) throw new TypeError('Audit hash must be lowercase SHA-256 hex');

  const { client, wallet } = await connected();
  const state = await testnetState(client);
  const start = state.validated_ledger?.seq;
  if (typeof start !== 'number' || !Number.isSafeInteger(start) || start <= 0) {
    throw new Error('XRPL validated ledger index is unavailable');
  }
  const lastLedgerSequence = start + LAST_LEDGER_OFFSET;
  if (lastLedgerSequence > 0xffffffff)
    throw new Error('XRPL expiry ledger exceeds the ledger index range');

  const tx = await client.autofill<AccountSet>({
    TransactionType: 'AccountSet',
    Account: wallet.classicAddress,
    Memos: [{ Memo: { MemoType: MEMO_TYPE, MemoData: utf8Hex(hash) } }],
  });
  if (typeof tx.Fee !== 'string' || !/^\d+$/.test(tx.Fee) || Number(tx.Fee) > MAX_FEE_DROPS) {
    throw new Error('XRPL autofilled fee exceeds policy');
  }
  const sequence = tx.Sequence;
  if (
    typeof sequence !== 'number' ||
    !Number.isInteger(sequence) ||
    sequence <= 0 ||
    sequence > 0xffffffff
  ) {
    throw new Error('XRPL sequence is unavailable');
  }

  tx.LastLedgerSequence = lastLedgerSequence;
  const signed = wallet.sign(tx);
  return {
    txBlob: signed.tx_blob,
    txHash: signed.hash,
    lastLedgerSequence,
    sequence,
    account: wallet.classicAddress,
    hash,
    searchFromLedger: start,
  };
}

export async function submitPrepared(
  prepared: PreparedAnchorTx,
  beforeSubmit?: () => Promise<void>,
): Promise<{ status: 'submitted' | 'unknown'; txHash: string }> {
  if (!prepared.txBlob || !/^[A-F0-9]{64}$/.test(prepared.txHash)) {
    throw new TypeError('Invalid prepared XRPL transaction');
  }
  const { client } = await connected();
  await testnetState(client);
  await beforeSubmit?.();
  try {
    await client.request({ command: 'submit', tx_blob: prepared.txBlob });
    return { status: 'submitted', txHash: prepared.txHash };
  } catch {
    return { status: 'unknown', txHash: prepared.txHash };
  }
}

type ExpiredAnchor = Extract<AnchorOutcome, { status: 'expired-not-applied' }>;
const verifiedExpiries = new WeakMap<ExpiredAnchor, number>();

export function verifiedAnchorExpiryStart(outcome: ExpiredAnchor): number | undefined {
  return verifiedExpiries.get(outcome);
}

type BoundedLookup = {
  command: 'tx';
  transaction: string;
  min_ledger: number;
  max_ledger: number;
};

type LookupResult = {
  outcome: AnchorOutcome;
  indication?: 'provisional' | 'invalid-validated';
};

function provesAbsence(error: unknown, request: BoundedLookup): boolean {
  if (!(error instanceof RippledError)) return false;
  const data = error.data;
  if (
    typeof data !== 'object' ||
    data === null ||
    !('error' in data) ||
    data.error !== 'txnNotFound' ||
    !('searched_all' in data) ||
    data.searched_all !== true ||
    !('request' in data)
  )
    return false;
  const echoed = data.request;
  if (typeof echoed !== 'object' || echoed === null) return false;
  return Object.entries(request).every(
    ([key, value]) => Object.hasOwn(echoed, key) && Reflect.get(echoed, key) === value,
  );
}

function unknown(txHash: string, reason: string): LookupResult {
  return { outcome: { status: 'unknown', txHash, reason } };
}

async function lookupOutcome(
  client: Client,
  prepared: PreparedAnchorTx,
  lookup: BoundedLookup,
  clio = false,
): Promise<LookupResult> {
  const { txHash } = prepared;
  const { min_ledger: start, max_ledger: end } = lookup;
  try {
    const state = await testnetState(client, clio);
    const validatedLedger = state.validated_ledger?.seq;
    const response = await client.request(lookup).catch((error: unknown) => {
      if (
        typeof validatedLedger === 'number' &&
        Number.isInteger(validatedLedger) &&
        validatedLedger > end &&
        validatedLedger <= 0xffffffff &&
        provesAbsence(error, lookup)
      ) {
        return null;
      }
      throw error;
    });
    if (response === null) {
      const expiry = Object.freeze({
        status: 'expired-not-applied',
        txHash,
        lastLedgerSequence: end,
      } as const);
      verifiedExpiries.set(expiry, start);
      return { outcome: expiry };
    }
    const result = response.result;
    if (!result || typeof result !== 'object') {
      return unknown(txHash, 'Transaction lookup response is malformed');
    }
    if (result.validated !== true) {
      return {
        ...unknown(txHash, 'Transaction is not validated'),
        indication: result.hash === txHash ? 'provisional' : undefined,
      };
    }

    const tx = 'tx_json' in result ? result.tx_json : result;
    const memo = Array.isArray(tx?.Memos) && tx.Memos.length === 1 ? tx.Memos[0]?.Memo : undefined;
    if (
      result.hash !== txHash ||
      tx?.Account !== prepared.account ||
      tx.TransactionType !== 'AccountSet' ||
      typeof memo?.MemoType !== 'string' ||
      memo.MemoType.toUpperCase() !== MEMO_TYPE ||
      typeof memo.MemoData !== 'string' ||
      memo.MemoData.toUpperCase() !== utf8Hex(prepared.hash)
    ) {
      return {
        ...unknown(txHash, 'Validated transaction identity or memo mismatch'),
        indication: 'invalid-validated',
      };
    }

    const ledgerIndex = result.ledger_index;
    const closeTime = result.close_time_iso;
    const meta = result.meta;
    const engine = typeof meta === 'object' && meta !== null ? meta.TransactionResult : undefined;
    if (
      typeof ledgerIndex === 'number' &&
      Number.isInteger(ledgerIndex) &&
      ledgerIndex >= start &&
      ledgerIndex <= end &&
      typeof closeTime === 'string' &&
      Number.isFinite(Date.parse(closeTime))
    ) {
      if (engine === 'tesSUCCESS') {
        return { outcome: { status: 'validated-success', txHash, ledgerIndex, closeTime } };
      }
      if (typeof engine === 'string' && /^tec[A-Z0-9_]+$/.test(engine)) {
        return { outcome: { status: 'validated-failure', txHash, ledgerIndex, result: engine } };
      }
    }
    return {
      ...unknown(txHash, 'Validated transaction outcome is incomplete'),
      indication: 'invalid-validated',
    };
  } catch {
    return unknown(txHash, 'Lookup failed or ledger history is insufficient to establish expiry');
  }
}

export async function resolveOutcome(
  prepared: PreparedAnchorTx,
  onSource?: (source: ReconciliationSource) => void,
): Promise<AnchorOutcome> {
  const { txHash, searchFromLedger: start, lastLedgerSequence: end } = prepared;
  if (
    !Number.isInteger(start) ||
    !Number.isInteger(end) ||
    start < 1 ||
    end < start ||
    end > 0xffffffff ||
    end - start >= 1000
  ) {
    return unknown(txHash, 'Transaction search range is invalid').outcome;
  }
  const generation = connectionGeneration;
  const lookup = {
    command: 'tx',
    transaction: txHash,
    min_ledger: start,
    max_ledger: end,
  } as const;
  onSource?.('primary');
  const primary = await connected()
    .then(({ client }) => lookupOutcome(client, prepared, lookup))
    .catch(() => unknown(txHash, 'Primary XRPL lookup unavailable'));

  const url = env.XRPL_RECONCILIATION_URL;
  if (primary.outcome.status !== 'unknown' || !url || generation !== connectionGeneration) {
    return primary.outcome;
  }

  onSource?.('fallback');
  const fallback = await reconciliationConnection(url)
    .then(({ lookup: read }) => read(prepared, lookup))
    .catch(() => unknown(txHash, 'Fallback XRPL lookup unavailable'));
  if (
    (primary.indication === 'invalid-validated' && fallback.outcome.status !== 'unknown') ||
    (primary.indication === 'provisional' && fallback.outcome.status === 'expired-not-applied')
  ) {
    return unknown(txHash, 'XRPL reconciliation evidence needs further verification').outcome;
  }
  return fallback.outcome;
}

export const xrplClient: XrplClient = {
  prepareAnchorTx,
  submitPrepared,
  resolveOutcome,
  async mintNft() {
    throw new Error('XRPL NFT minting not implemented yet (M5, Sprint 4)');
  },
};
