import { Network } from '@blend-capital/blend-sdk';
import {
  Account,
  Address,
  BASE_FEE,
  Contract,
  nativeToScVal,
  rpc,
  scValToNative,
  TransactionBuilder,
  xdr,
} from '@stellar/stellar-sdk';
import allocations from '../data/blnt_backfill_allocations.json';

const VIEW_SOURCE = 'GANXGJV2RNOFMOSQ2DTI3RKDBAVERXUVFC27KW3RLVQCLB3RYNO3AAI4';
export const BLNT_BACKFILL_ID = process.env.NEXT_PUBLIC_BLNT_BACKFILL || '';
export const BLNT_LOCKUP_BACKFILL_ID = process.env.NEXT_PUBLIC_BLNT_LOCKUP_BACKFILL || '';
export const BLNT_SUPPLEMENTAL_BACKFILL_ID =
  process.env.NEXT_PUBLIC_BLNT_SUPPLEMENTAL_BACKFILL || '';

export interface BackfillEmissionsState {
  totalAllocation: bigint;
  vestedAllocation: bigint;
  claimable: bigint;
  vestingStart: bigint;
  vestingEnd: bigint;
}

export interface ContributorGrantState {
  totalAllocation: bigint;
  vestedAllocation: bigint;
  claimable: bigint;
  claimed: bigint;
  unclaimed: bigint;
  vestingStart: bigint;
  vestingEnd: bigint;
}

export interface LockupBackfillClaimState {
  totalAllocation: bigint;
  vestedAllocation: bigint;
  claimable: bigint;
  claimed: bigint;
  unclaimed: bigint;
}

export interface SupplementalBackfillFundingState {
  blnt: string;
  owner: string;
  v1Backfill: string;
  v1Allowance: bigint;
  v1ClaimsClosed: boolean;
  v1FundingGap: bigint;
  v2Allowance: bigint;
  claimsClosed: boolean;
  custody: bigint;
  fundingGap: bigint;
  outstanding: bigint;
  latestLedger: number;
}

export interface BackfillSwapState {
  legacyBlndToken: string;
  blntToken: string;
  remainingCapacity: bigint;
  swapDeadline: bigint;
  ledgerCloseTime: bigint;
}

export function getBackfillAllocation(address: string): bigint {
  const rawAllocation = (allocations as Record<string, string>)[address];
  return rawAllocation === undefined ? BigInt(0) : BigInt(rawAllocation);
}

export function buildClaimBackfillOperation(backfillId: string, user: string): xdr.Operation {
  return new Contract(backfillId).call('claim_backfill', Address.fromString(user).toScVal());
}

export function buildClaimGrantOperation(backfillId: string, user: string): xdr.Operation {
  return new Contract(backfillId).call('claim_grant', Address.fromString(user).toScVal());
}

export function buildClaimAndFundOperation(lockupBackfillId: string): xdr.Operation {
  return new Contract(lockupBackfillId).call('claim_and_fund');
}

export function buildClaimLockupBackfillOperation(
  lockupBackfillId: string,
  beneficiary: string
): xdr.Operation {
  return new Contract(lockupBackfillId).call(
    'claim',
    Address.fromString(beneficiary).toScVal()
  );
}

export function buildApproveBackfillFundingOperation(
  blntTokenId: string,
  owner: string,
  backfillId: string,
  amount: bigint,
  expirationLedger: number
): xdr.Operation {
  return new Contract(blntTokenId).call(
    'approve',
    Address.fromString(owner).toScVal(),
    Address.fromString(backfillId).toScVal(),
    nativeToScVal(amount, { type: 'i128' }),
    nativeToScVal(expirationLedger, { type: 'u32' })
  );
}

export function buildSwapBlndForBlntOperation(
  backfillId: string,
  user: string,
  blntAmount: bigint
): xdr.Operation {
  return new Contract(backfillId).call(
    'swap_blnd_for_blnt',
    Address.fromString(user).toScVal(),
    nativeToScVal(blntAmount, { type: 'i128' })
  );
}

function buildViewTransaction(
  networkPassphrase: string,
  backfillId: string,
  method: string,
  args: xdr.ScVal[] = []
) {
  return new TransactionBuilder(new Account(VIEW_SOURCE, '0'), {
    fee: BASE_FEE,
    networkPassphrase,
    timebounds: { minTime: 0, maxTime: 0 },
  })
    .addOperation(new Contract(backfillId).call(method, ...args))
    .build();
}

async function simulateBigIntView(
  stellarRpc: rpc.Server,
  networkPassphrase: string,
  backfillId: string,
  method: string,
  args: xdr.ScVal[] = []
): Promise<bigint> {
  const response = await stellarRpc.simulateTransaction(
    buildViewTransaction(networkPassphrase, backfillId, method, args)
  );
  if (!rpc.Api.isSimulationSuccess(response) || response.result?.retval === undefined) {
    throw new Error(`Unable to load BLNT backfill ${method} view`);
  }
  return BigInt(scValToNative(response.result.retval));
}

async function simulateAddressView(
  stellarRpc: rpc.Server,
  networkPassphrase: string,
  backfillId: string,
  method: string
): Promise<string> {
  const response = await stellarRpc.simulateTransaction(
    buildViewTransaction(networkPassphrase, backfillId, method)
  );
  if (!rpc.Api.isSimulationSuccess(response) || response.result?.retval === undefined) {
    throw new Error(`Unable to load BLNT backfill ${method} view`);
  }
  return scValToNative(response.result.retval).toString();
}

async function simulateBoolView(
  stellarRpc: rpc.Server,
  networkPassphrase: string,
  contractId: string,
  method: string
): Promise<boolean> {
  const response = await stellarRpc.simulateTransaction(
    buildViewTransaction(networkPassphrase, contractId, method)
  );
  if (!rpc.Api.isSimulationSuccess(response) || response.result?.retval === undefined) {
    throw new Error(`Unable to load BLNT backfill ${method} view`);
  }
  const value = scValToNative(response.result.retval);
  if (typeof value !== 'boolean') {
    throw new Error(`BLNT backfill ${method} view returned an invalid response`);
  }
  return value;
}

function calculateVestedAllocation(
  allocation: bigint,
  start: bigint,
  end: bigint,
  now: bigint
): bigint {
  if (now <= start) return BigInt(0);
  if (now >= end) return allocation;
  const duration = end - start;
  if (duration <= BigInt(0)) {
    throw new Error('Invalid BLNT backfill vesting schedule');
  }
  return (allocation * (now - start)) / duration;
}

async function loadContributorGrantMapValue(
  stellarRpc: rpc.Server,
  backfillId: string,
  grantee: string,
  key: 'GrantClaims' | 'GrantProgress'
): Promise<bigint> {
  const grantKey = xdr.LedgerKey.contractData(
    new xdr.LedgerKeyContractData({
      contract: Address.fromString(backfillId).toScAddress(),
      key: xdr.ScVal.scvVec([xdr.ScVal.scvSymbol(key)]),
      durability: xdr.ContractDataDurability.persistent,
    })
  );
  const response = await stellarRpc.getLedgerEntries(grantKey);
  if (response.entries.length !== 1) return BigInt(0);

  const entry = xdr.expectUnionVariant(response.entries[0].val, 'contractData').contractData.val;
  const grants = scValToNative(entry) as Record<string, unknown>;
  const allocation = grants?.[grantee];
  return typeof allocation === 'bigint' && allocation > BigInt(0) ? allocation : BigInt(0);
}

export async function loadBackfillEmissionsState(
  network: Network,
  backfillId: string,
  claimant: string
): Promise<BackfillEmissionsState> {
  const totalAllocation = getBackfillAllocation(claimant);
  if (totalAllocation === BigInt(0)) {
    return {
      totalAllocation,
      vestedAllocation: BigInt(0),
      claimable: BigInt(0),
      vestingStart: BigInt(0),
      vestingEnd: BigInt(0),
    };
  }

  const stellarRpc = new rpc.Server(network.rpc, network.opts);
  const claimantScVal = Address.fromString(claimant).toScVal();
  const [claimable, vestingStart, vestingEnd, latestLedger] = await Promise.all([
    simulateBigIntView(stellarRpc, network.passphrase, backfillId, 'get_backfill_claimable', [
      claimantScVal,
    ]),
    simulateBigIntView(stellarRpc, network.passphrase, backfillId, 'get_vesting_start'),
    simulateBigIntView(stellarRpc, network.passphrase, backfillId, 'get_vesting_end'),
    stellarRpc.getLatestLedger(),
  ]);
  const now = BigInt(latestLedger.closeTime);

  return {
    totalAllocation,
    vestedAllocation: calculateVestedAllocation(totalAllocation, vestingStart, vestingEnd, now),
    claimable,
    vestingStart,
    vestingEnd,
  };
}

export async function loadContributorGrantState(
  network: Network,
  backfillId: string,
  grantee: string
): Promise<ContributorGrantState | null> {
  const stellarRpc = new rpc.Server(network.rpc, network.opts);
  const [totalAllocation, claimed] = await Promise.all([
    loadContributorGrantMapValue(stellarRpc, backfillId, grantee, 'GrantClaims'),
    loadContributorGrantMapValue(stellarRpc, backfillId, grantee, 'GrantProgress'),
  ]);
  if (totalAllocation === BigInt(0)) return null;

  const granteeScVal = Address.fromString(grantee).toScVal();
  const [claimable, vestingStart, vestingEnd, latestLedger] = await Promise.all([
    simulateBigIntView(stellarRpc, network.passphrase, backfillId, 'get_grant_claimable', [
      granteeScVal,
    ]),
    simulateBigIntView(stellarRpc, network.passphrase, backfillId, 'get_grant_vesting_start'),
    simulateBigIntView(stellarRpc, network.passphrase, backfillId, 'get_grant_vesting_end'),
    stellarRpc.getLatestLedger(),
  ]);
  const now = BigInt(latestLedger.closeTime);

  return {
    totalAllocation,
    vestedAllocation: calculateVestedAllocation(totalAllocation, vestingStart, vestingEnd, now),
    claimable,
    claimed,
    unclaimed: totalAllocation - claimed,
    vestingStart,
    vestingEnd,
  };
}

export async function loadLockupBackfillOwner(
  network: Network,
  lockupBackfillId: string
): Promise<string> {
  const stellarRpc = new rpc.Server(network.rpc, network.opts);
  const response = await stellarRpc.simulateTransaction(
    buildViewTransaction(network.passphrase, lockupBackfillId, 'get_config')
  );
  if (!rpc.Api.isSimulationSuccess(response) || response.result?.retval === undefined) {
    throw new Error('Unable to load BLNT lockup backfill configuration');
  }

  const config = scValToNative(response.result.retval) as Record<string, unknown>;
  const owner = config?.owner;
  if (typeof owner !== 'string') {
    throw new Error('BLNT lockup backfill configuration has no owner');
  }
  return owner;
}

export async function loadLockupBackfillClaimState(
  network: Network,
  lockupBackfillId: string,
  beneficiary: string
): Promise<LockupBackfillClaimState | null> {
  const stellarRpc = new rpc.Server(network.rpc, network.opts);
  const response = await stellarRpc.simulateTransaction(
    buildViewTransaction(network.passphrase, lockupBackfillId, 'get_claim', [
      Address.fromString(beneficiary).toScVal(),
    ])
  );

  if (rpc.Api.isSimulationError(response) && response.error.includes('Error(Contract, #1510)')) {
    return null;
  }
  if (!rpc.Api.isSimulationSuccess(response) || response.result?.retval === undefined) {
    throw new Error('Unable to load BLNT lockup backfill claim');
  }

  const claim = scValToNative(response.result.retval) as Record<string, unknown>;
  const allocation = claim?.allocation;
  const claimed = claim?.claimed;
  const payable = claim?.payable;
  const unclaimed = claim?.unclaimed;
  const vested = claim?.vested;
  if (
    typeof allocation !== 'bigint' ||
    typeof claimed !== 'bigint' ||
    typeof payable !== 'bigint' ||
    typeof unclaimed !== 'bigint' ||
    typeof vested !== 'bigint'
  ) {
    throw new Error('BLNT lockup backfill claim has an invalid response');
  }

  return {
    totalAllocation: allocation,
    vestedAllocation: vested,
    claimable: payable,
    claimed,
    unclaimed,
  };
}

export async function loadSupplementalBackfillFundingState(
  network: Network,
  supplementalBackfillId: string
): Promise<SupplementalBackfillFundingState> {
  const stellarRpc = new rpc.Server(network.rpc, network.opts);
  const configResponse = await stellarRpc.simulateTransaction(
    buildViewTransaction(network.passphrase, supplementalBackfillId, 'get_config')
  );
  if (!rpc.Api.isSimulationSuccess(configResponse) || configResponse.result?.retval === undefined) {
    throw new Error('Unable to load supplemental BLNT backfill configuration');
  }

  const config = scValToNative(configResponse.result.retval) as Record<string, unknown>;
  const blnt = config?.blnt;
  const owner = config?.owner;
  const v1Backfill = config?.v1_backfill;
  if (typeof blnt !== 'string' || typeof owner !== 'string' || typeof v1Backfill !== 'string') {
    throw new Error('Supplemental BLNT backfill configuration is invalid');
  }

  const ownerScVal = Address.fromString(owner).toScVal();
  const v1SpenderScVal = Address.fromString(v1Backfill).toScVal();
  const v2SpenderScVal = Address.fromString(supplementalBackfillId).toScVal();
  const [
    v1Allowance,
    v2Allowance,
    v1ClaimsClosed,
    claimsClosed,
    v1TotalsResponse,
    totalsResponse,
    latestLedger,
  ] = await Promise.all([
    simulateBigIntView(stellarRpc, network.passphrase, blnt, 'allowance', [
      ownerScVal,
      v1SpenderScVal,
    ]),
    simulateBigIntView(stellarRpc, network.passphrase, blnt, 'allowance', [
      ownerScVal,
      v2SpenderScVal,
    ]),
    simulateBoolView(stellarRpc, network.passphrase, v1Backfill, 'claims_closed'),
    simulateBoolView(stellarRpc, network.passphrase, supplementalBackfillId, 'claims_closed'),
    stellarRpc.simulateTransaction(
      buildViewTransaction(network.passphrase, v1Backfill, 'get_totals')
    ),
    stellarRpc.simulateTransaction(
      buildViewTransaction(network.passphrase, supplementalBackfillId, 'get_totals')
    ),
    stellarRpc.getLatestLedger(),
  ]);
  if (
    !rpc.Api.isSimulationSuccess(v1TotalsResponse) ||
    v1TotalsResponse.result?.retval === undefined
  ) {
    throw new Error('Unable to load V1 BLNT backfill totals');
  }
  if (!rpc.Api.isSimulationSuccess(totalsResponse) || totalsResponse.result?.retval === undefined) {
    throw new Error('Unable to load supplemental BLNT backfill totals');
  }

  const v1Totals = scValToNative(v1TotalsResponse.result.retval) as Record<string, unknown>;
  const v1FundingGap = v1Totals?.funding_gap;
  if (typeof v1FundingGap !== 'bigint') {
    throw new Error('V1 BLNT backfill totals are invalid');
  }

  const totals = scValToNative(totalsResponse.result.retval) as Record<string, unknown>;
  const custody = totals?.custody;
  const fundingGap = totals?.funding_gap;
  const outstanding = totals?.outstanding;
  if (
    typeof custody !== 'bigint' ||
    typeof fundingGap !== 'bigint' ||
    typeof outstanding !== 'bigint'
  ) {
    throw new Error('Supplemental BLNT backfill totals are invalid');
  }

  return {
    blnt,
    owner,
    v1Backfill,
    v1Allowance,
    v1ClaimsClosed,
    v1FundingGap,
    v2Allowance,
    claimsClosed,
    custody,
    fundingGap,
    outstanding,
    latestLedger: latestLedger.sequence,
  };
}

export async function loadBackfillSwapState(
  network: Network,
  backfillId: string
): Promise<BackfillSwapState> {
  const stellarRpc = new rpc.Server(network.rpc, network.opts);
  const [legacyBlndToken, blntToken, remainingCapacity, swapDeadline, latestLedger] =
    await Promise.all([
      simulateAddressView(stellarRpc, network.passphrase, backfillId, 'get_legacy_blnd_token'),
      simulateAddressView(stellarRpc, network.passphrase, backfillId, 'get_blnt_token'),
      simulateBigIntView(stellarRpc, network.passphrase, backfillId, 'get_remaining_swap_capacity'),
      simulateBigIntView(stellarRpc, network.passphrase, backfillId, 'get_swap_deadline'),
      stellarRpc.getLatestLedger(),
    ]);

  return {
    legacyBlndToken,
    blntToken,
    remainingCapacity,
    swapDeadline,
    ledgerCloseTime: BigInt(latestLedger.closeTime),
  };
}
