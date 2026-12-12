import {
  addReflectorEntries,
  BackstopClaimV1Args,
  BackstopClaimV2Args,
  BackstopClaimArgsV3,
  BackstopContractV1,
  BackstopContractV2,
  BackstopContractV3,
  ContractErrorType,
  Network,
  parseError,
  PoolBackstopActionArgs,
  PoolClaimArgs,
  PoolContractV2,
  PoolContractV3,
  Positions,
  SubmitArgs,
  TierBackstopActionArgsV3,
} from '@blend-capital/blend-sdk';
import { SwkAppDarkTheme } from '@creit.tech/stellar-wallets-kit';
import {
  Asset,
  Networks,
  Operation,
  rpc,
  Transaction,
  TransactionBuilder,
  xdr,
} from '@stellar/stellar-sdk';
import React, { useContext, useEffect, useState } from 'react';
import { useLocalStorageState } from '../hooks';
import { useQueryClientCacheCleaner } from '../hooks/api';
import { PoolMeta } from '../hooks/types';
import {
  BLNT_BACKFILL_ID,
  BLNT_LOCKUP_BACKFILL_ID,
  BLNT_SUPPLEMENTAL_BACKFILL_ID,
  buildApproveBackfillFundingOperation,
  buildClaimAndFundOperation,
  buildClaimBackfillOperation,
  buildClaimGrantOperation,
  buildClaimLockupBackfillOperation,
  buildSwapBlndForBlntOperation,
} from '../utils/blnt_backfill';
import {
  BLNT_BACKSTOP_MANAGER_HELPER_ID,
  buildBackstopManagerDepositAndClaimOperation,
} from '../utils/blnt_backstop_manager_helper';
import { CometClient, CometLiquidityArgs, CometSingleSidedDepositArgs } from '../utils/comet';
import { buildLegacyLpReturnOperation, YSC_RECOVERY_ADDRESS } from '../utils/legacy_lp_return';
import { BACKSTOP_IDS, isV2Contracts, Version } from '../utils/version';
import { useSettings } from './settings';

type WalletKit = typeof import('@creit.tech/stellar-wallets-kit').StellarWalletsKit;
type WalletKitNetwork = import('@creit.tech/stellar-wallets-kit').Networks;
type WalletModule = import('@creit.tech/stellar-wallets-kit').ModuleInterface;
type WalletModuleConstructor = new () => WalletModule;
type WalletConnectModuleInstance = WalletModule & {
  disconnect(): Promise<void>;
};
type WalletConnectModuleConstructor = new (options: {
  projectId: string;
  metadata: {
    name: string;
    description: string;
    url: string;
    icons: string[];
  };
  allowedChains: string[];
}) => WalletConnectModuleInstance;
type BackstopActionArgs = PoolBackstopActionArgs | TierBackstopActionArgsV3;
const POOL_WASM_V2 = 'a41fc53d6753b6c04eb15b021c55052366a4c8e0e21bc72700f461264ec1350e';

function usesV2Backstop(poolMeta: PoolMeta): boolean {
  return isV2Contracts(poolMeta.version) || poolMeta.wasmHash === POOL_WASM_V2;
}

function backstopV2Id(poolMeta: PoolMeta): string {
  return poolMeta.version === Version.V1
    ? BACKSTOP_IDS[Version.V1]
    : BACKSTOP_IDS[poolMeta.version];
}

const WALLET_CONNECT_ID = 'wallet_connect';
const SOROBAN_INSTRUCTION_LEEWAY_PERCENT = BigInt(15);
const PERCENT_SCALAR = BigInt(100);

function bytesToHex(value: Uint8Array): string {
  return Array.from(value, (byte) => byte.toString(16).padStart(2, '0')).join('');
}

// A simulation can use a same-ledger reserve shortcut while execution in a later
// ledger must accrue interest. Keep enough instruction and fee headroom for the
// more expensive path without changing the simulated footprint.
function addSorobanInstructionLeeway(transaction: Transaction): Transaction {
  const transactionExt = xdr.expectUnionVariant(
    xdr.expectUnionVariant(transaction.toEnvelope(), 'envelopeTypeTx').v1.tx.ext,
    'sorobanData'
  );
  const sorobanData = transactionExt.sorobanData;
  const instructions = BigInt(sorobanData.resources.instructions);
  const resourceFee = sorobanData.resourceFee;
  const totalFee = BigInt(transaction.fee);

  if (resourceFee > totalFee) {
    throw new Error('Soroban resource fee exceeds the transaction fee.');
  }

  const paddedInstructions =
    (instructions * (PERCENT_SCALAR + SOROBAN_INSTRUCTION_LEEWAY_PERCENT) +
      PERCENT_SCALAR -
      BigInt(1)) /
    PERCENT_SCALAR;
  const paddedResourceFee =
    (resourceFee * (PERCENT_SCALAR + SOROBAN_INSTRUCTION_LEEWAY_PERCENT) +
      PERCENT_SCALAR -
      BigInt(1)) /
    PERCENT_SCALAR;

  const paddedSorobanData = new xdr.SorobanTransactionData({
    ext: sorobanData.ext,
    resources: new xdr.SorobanResources({
      footprint: sorobanData.resources.footprint,
      instructions: Number(paddedInstructions),
      diskReadBytes: sorobanData.resources.diskReadBytes,
      writeBytes: sorobanData.resources.writeBytes,
    }),
    resourceFee: paddedResourceFee,
  });

  return TransactionBuilder.cloneFrom(transaction, {
    fee: (totalFee - resourceFee).toString(),
    sorobanData: paddedSorobanData,
  }).build();
}

export interface IWalletContext {
  connected: boolean;
  walletAddress: string;
  txStatus: TxStatus;
  lastTxHash: string | undefined;
  lastTxFailure: string | undefined;
  txType: TxType;
  walletId: string | undefined;
  txInclusionFee: InclusionFee;

  isLoading: boolean;
  connect: (handleSuccess: (success: boolean) => void) => Promise<void>;
  disconnect: () => void;
  refresh: (handleSuccess: (success: boolean) => void) => Promise<void>;
  clearLastTx: () => void;
  restore: (sim: rpc.Api.SimulateTransactionRestoreResponse) => Promise<void>;
  poolSubmit: (
    poolMeta: PoolMeta,
    submitArgs: SubmitArgs,
    sim: boolean
  ) => Promise<rpc.Api.SimulateTransactionResponse | undefined>;
  poolClaim: (
    poolMeta: PoolMeta,
    claimArgs: PoolClaimArgs,
    sim: boolean
  ) => Promise<rpc.Api.SimulateTransactionResponse | undefined>;
  backstopDeposit(
    poolMeta: PoolMeta,
    args: BackstopActionArgs,
    sim: boolean
  ): Promise<rpc.Api.SimulateTransactionResponse | undefined>;
  transferLegacyLpToYsc(
    amount: bigint
  ): Promise<rpc.Api.SimulateTransactionRestoreResponse | undefined>;
  backstopWithdraw(
    poolMeta: PoolMeta,
    args: BackstopActionArgs,
    sim: boolean
  ): Promise<rpc.Api.SimulateTransactionResponse | undefined>;
  backstopQueueWithdrawal(
    poolMeta: PoolMeta,
    args: BackstopActionArgs,
    sim: boolean
  ): Promise<rpc.Api.SimulateTransactionResponse | undefined>;
  backstopDequeueWithdrawal(
    poolMeta: PoolMeta,
    args: BackstopActionArgs,
    sim: boolean
  ): Promise<rpc.Api.SimulateTransactionResponse | undefined>;
  backstopClaim(
    poolMeta: PoolMeta,
    args: BackstopClaimV1Args | BackstopClaimV2Args | BackstopClaimArgsV3,
    sim: boolean
  ): Promise<rpc.Api.SimulateTransactionResponse | undefined>;
  backfillClaim(
    user: string,
    sim: boolean
  ): Promise<rpc.Api.SimulateTransactionResponse | undefined>;
  contributorGrantClaim(
    user: string,
    sim: boolean
  ): Promise<rpc.Api.SimulateTransactionResponse | undefined>;
  lockupBackfillClaim(
    user: string,
    sim: boolean
  ): Promise<rpc.Api.SimulateTransactionResponse | undefined>;
  supplementalBackfillClaim(
    user: string,
    sim: boolean
  ): Promise<rpc.Api.SimulateTransactionResponse | undefined>;
  backfillFundingApprove(
    blntTokenId: string,
    backfillId: string,
    amount: bigint,
    expirationLedger: number,
    sim: boolean
  ): Promise<rpc.Api.SimulateTransactionResponse | undefined>;
  contributorClaimAndFund(sim: boolean): Promise<rpc.Api.SimulateTransactionResponse | undefined>;
  backstopManagerDepositAndClaim(
    sim: boolean
  ): Promise<rpc.Api.SimulateTransactionResponse | undefined>;
  backstopManagerInvoke(
    operation: xdr.Operation,
    sim: boolean,
    poolId?: string
  ): Promise<rpc.Api.SimulateTransactionResponse | undefined>;
  backfillSwapBlndForBlnt(
    user: string,
    blntAmount: bigint,
    sim: boolean
  ): Promise<rpc.Api.SimulateTransactionResponse | undefined>;
  cometSingleSidedDeposit(
    cometPoolId: string,
    args: CometSingleSidedDepositArgs,
    sim: boolean
  ): Promise<rpc.Api.SimulateTransactionResponse | undefined>;
  cometJoin(
    cometPoolId: string,
    args: CometLiquidityArgs,
    sim: boolean
  ): Promise<rpc.Api.SimulateTransactionResponse | undefined>;
  cometExit(
    cometPoolId: string,
    args: CometLiquidityArgs,
    sim: boolean
  ): Promise<rpc.Api.SimulateTransactionResponse | undefined>;
  createTrustlines(asset: Asset[]): Promise<void>;
  getNetworkDetails(): Promise<Network & { horizonUrl: string }>;
  setTxInclusionFee: (inclusionFee: InclusionFee) => void;
}

export enum TxStatus {
  NONE,
  BUILDING,
  SIGNING,
  SUBMITTING,
  SUCCESS,
  FAIL,
}

export enum TxType {
  // Submit a contract invocation
  CONTRACT,
  // A transaction that is a pre-requisite for another transaction
  PREREQ,
}

export interface InclusionFee {
  type: 'Low' | 'Medium' | 'High';
  fee: string;
}

// Lazy-initialized wallet kit modules. These are only created in the browser
// to avoid running wallet kit constructors during Next.js static page generation.
let walletConnectModule: WalletConnectModuleInstance | undefined;
let walletKitPromise: Promise<WalletKit> | undefined;

async function getWalletKit(): Promise<WalletKit> {
  if (!walletKitPromise) {
    walletKitPromise = initializeWalletKit();
  }
  return walletKitPromise;
}

async function initializeWalletKit(): Promise<WalletKit> {
  const [
    walletKitExports,
    albedoExports,
    freighterExports,
    hanaExports,
    hotWalletExports,
    ledgerExports,
    lobstrExports,
    walletConnectExports,
    xBullExports,
  ] = await Promise.all([
    import('@creit.tech/stellar-wallets-kit'),
    import('@creit.tech/stellar-wallets-kit/modules/albedo'),
    import('@creit.tech/stellar-wallets-kit/modules/freighter'),
    import('@creit.tech/stellar-wallets-kit/modules/hana'),
    import('@creit.tech/stellar-wallets-kit/modules/hotwallet'),
    import('@creit.tech/stellar-wallets-kit/modules/ledger'),
    import('@creit.tech/stellar-wallets-kit/modules/lobstr'),
    import('@creit.tech/stellar-wallets-kit/modules/wallet-connect'),
    import('@creit.tech/stellar-wallets-kit/modules/xbull'),
  ]);

  const { Networks: WalletKitNetworks, StellarWalletsKit } = walletKitExports;
  // Wallet-kit 2.7.1 ships declarations beside these ESM files but does not
  // associate them with its subpath export map. Keep the cast at this package
  // boundary while retaining the concrete module interfaces used below.
  const { AlbedoModule } = albedoExports as unknown as {
    AlbedoModule: WalletModuleConstructor;
  };
  const { FreighterModule } = freighterExports as unknown as {
    FreighterModule: WalletModuleConstructor;
  };
  const { HanaModule } = hanaExports as unknown as { HanaModule: WalletModuleConstructor };
  const { HotWalletModule } = hotWalletExports as unknown as {
    HotWalletModule: WalletModuleConstructor;
  };
  const { LedgerModule } = ledgerExports as unknown as { LedgerModule: WalletModuleConstructor };
  const { LobstrModule } = lobstrExports as unknown as { LobstrModule: WalletModuleConstructor };
  const { WalletConnectModule, WalletConnectTargetChain } = walletConnectExports as unknown as {
    WalletConnectModule: WalletConnectModuleConstructor;
    WalletConnectTargetChain: { PUBLIC: string; TESTNET: string };
  };
  const { XBULL_ID, xBullModule } = xBullExports as unknown as {
    XBULL_ID: string;
    xBullModule: WalletModuleConstructor;
  };

  if (!walletConnectModule) {
    walletConnectModule = new WalletConnectModule({
      projectId: '054187587f6dfcce94d7e2c799aa9c58',
      metadata: {
        name: process.env.NEXT_PUBLIC_WALLET_CONNECT_NAME ?? 'BLNT Trade',
        description: `BLNT Trade is a web interface for BLNT V3 and supported Blend markets on Stellar.`,
        url: process.env.NEXT_PUBLIC_WALLET_CONNECT_URL ?? 'https://blnt.trade',
        icons: [
          'https://blnt.trade/icon-512x512.png',
        ],
      },
      allowedChains: [
        process.env.NEXT_PUBLIC_PASSPHRASE === WalletKitNetworks.PUBLIC
          ? WalletConnectTargetChain.PUBLIC
          : WalletConnectTargetChain.TESTNET,
      ],
    });

    StellarWalletsKit.init({
      theme: SwkAppDarkTheme,
      network: (process.env.NEXT_PUBLIC_PASSPHRASE ??
        WalletKitNetworks.TESTNET) as WalletKitNetwork,
      selectedWalletId: XBULL_ID,
      modules: [
        new xBullModule(),
        new FreighterModule(),
        new LobstrModule(),
        new AlbedoModule(),
        new HanaModule(),
        new LedgerModule(),
        walletConnectModule,
        new HotWalletModule(),
      ],
    });
  }
  return StellarWalletsKit;
}

const WalletContext = React.createContext<IWalletContext | undefined>(undefined);

export const WalletProvider: React.FC<React.PropsWithChildren> = ({ children }) => {
  const { network } = useSettings();

  const { cleanWalletCache, cleanBackstopCache, cleanPoolCache, cleanBackstopPoolCache } =
    useQueryClientCacheCleaner();

  const stellarRpc = new rpc.Server(network.rpc, network.opts);

  const [connected, setConnected] = useState<boolean>(false);
  const [autoConnect, setAutoConnect] = useLocalStorageState('autoConnectWallet', 'false');
  const [loading, setLoading] = useState<boolean>(false);
  const [txStatus, setTxStatus] = useState<TxStatus>(TxStatus.NONE);
  const [txHash, setTxHash] = useState<string | undefined>(undefined);
  const [txFailure, setTxFailure] = useState<string | undefined>(undefined);
  const [txType, setTxType] = useState<TxType>(TxType.CONTRACT);
  const [txInclusionFee, setTxInclusionFee] = useState<InclusionFee>({
    type: 'Medium',
    fee: '2000',
  });

  // wallet state
  const [walletAddress, setWalletAddress] = useState<string>('');

  useEffect(() => {
    // @dev: timeout ensures chrome has the ability to load extensions
    // if the wallet is already connected, this will be a no-op
    if (!connected) {
      if (
        autoConnect !== undefined &&
        autoConnect !== 'false' &&
        autoConnect !== WALLET_CONNECT_ID
      ) {
        // attempt to auto-connect wallet
        setTimeout(() => {
          getWalletKit()
            .then((walletKit) => {
              walletKit.setWallet(autoConnect);
              handleSetWalletAddress();
            })
            .catch((e) => console.error('Unable to initialize wallet kit: ', e));
        }, 750);
      } else {
        // initialize wallet kit
        setTimeout(() => {
          getWalletKit().catch((e) => console.error('Unable to initialize wallet kit: ', e));
        }, 750);
      }
    }
  }, [autoConnect]);

  function setFailureMessage(message: string | undefined) {
    if (message) {
      // some contract failures include diagnostic information. If so, try and remove it.
      let substrings = message.split('Event log (newest first):');
      if (substrings.length > 1) {
        setTxFailure(`Contract Error: ${substrings[0].trimEnd()}`);
      } else {
        setTxFailure(`Stellar Error: ${message}`);
      }
    }
  }

  /**
   * Connect a wallet to the application via the walletKit
   */
  async function handleSetWalletAddress(): Promise<boolean> {
    try {
      const walletKit = await getWalletKit();
      const { address: publicKey } = await walletKit.fetchAddress();
      if (publicKey === '' || publicKey == undefined) {
        console.error('Unable to load wallet key: ', publicKey);
        return false;
      }
      setWalletAddress(publicKey);
      setConnected(true);
      return true;
    } catch (e: any) {
      console.error('Unable to load wallet information: ', e);
      return false;
    }
  }

  /**
   * Open up a modal to connect the user's browser wallet
   */
  async function connect(handleSuccess: (success: boolean) => void) {
    try {
      setLoading(true);
      const walletKit = await getWalletKit();
      // clear any existing WalletConnect session before establishing a new one,
      // otherwise the kit accumulates stale sessions for the same address
      if (walletConnectModule !== undefined) {
        try {
          await walletConnectModule.disconnect();
        } catch (e) {
          console.error('Error disconnecting existing WalletConnect sessions:', e);
        }
      }
      const { address: publicKey } = await walletKit.authModal();
      if (publicKey === '' || publicKey == undefined) {
        console.error('Unable to load wallet key: ', publicKey);
        handleSuccess(false);
        setLoading(false);
        return;
      }
      const selectedWalletId = walletKit.selectedModule.productId;
      setWalletAddress(publicKey);
      setConnected(true);
      setAutoConnect(selectedWalletId);
      handleSuccess(true);
      setLoading(false);
    } catch (e: any) {
      setLoading(false);
      handleSuccess(false);
      // the kit rejects with { code: -1 } when the user simply closes the modal
      if (e?.code !== -1) {
        console.error('Unable to connect wallet: ', e);
      }
    }
  }

  /**
   * Refresh the current wallet address from the active wallet
   */
  async function refresh(handleSuccess: (success: boolean) => void) {
    let result = await handleSetWalletAddress();
    handleSuccess(result);
  }

  /**
   * Disconnect from the user's browser wallet
   */
  async function disconnect() {
    if (autoConnect === WALLET_CONNECT_ID && walletConnectModule !== undefined) {
      try {
        await walletConnectModule.disconnect();
      } catch (e) {
        console.error('Error disconnecting WalletConnect session:', e);
      }
    }
    try {
      const walletKit = await getWalletKit();
      await walletKit.disconnect();
    } catch (e) {
      console.error('Error disconnecting wallet session from wallet kit:', e);
    }
    setWalletAddress('');
    setConnected(false);
    setAutoConnect('false');
    cleanWalletCache();
  }

  /**
   * Sign an XDR string with the connected user's wallet
   * @param xdr - The XDR to sign
   * @param networkPassphrase - The network passphrase
   * @returns - The signed XDR as a base64 string
   */
  async function sign(xdr: string): Promise<string> {
    if (connected) {
      setTxStatus(TxStatus.SIGNING);
      try {
        const walletKit = await getWalletKit();
        let { signedTxXdr } = await walletKit.signTransaction(xdr, {
          address: walletAddress,
          networkPassphrase: network.passphrase as WalletKitNetwork,
        });
        setTxStatus(TxStatus.SUBMITTING);
        return signedTxXdr;
      } catch (e: any) {
        if (e === 'User declined access') {
          setTxFailure('Transaction rejected by wallet.');
        } else if (typeof e === 'string') {
          setTxFailure(e);
        } else if (e instanceof Error || e?.message) {
          const message: string = e.message || 'Unknown error';
          setTxFailure(message);
        } else {
          setTxFailure('An unexpected error occurred while signing the transaction.');
        }

        setTxStatus(TxStatus.FAIL);
        throw e;
      }
    } else {
      throw new Error('Not connected to a wallet');
    }
  }

  async function restore(sim: rpc.Api.SimulateTransactionRestoreResponse): Promise<void> {
    let account = await stellarRpc.getAccount(walletAddress);
    setTxStatus(TxStatus.BUILDING);
    let fee = parseInt(sim.restorePreamble.minResourceFee) + parseInt(txInclusionFee.fee);
    let restore_tx = new TransactionBuilder(account, { fee: fee.toString() })
      .setNetworkPassphrase(network.passphrase)
      .setTimeout(0)
      .setSorobanData(sim.restorePreamble.transactionData.build())
      .addOperation(Operation.restoreFootprint({}))
      .build();
    let signed_restore_tx = new Transaction(await sign(restore_tx.toXdr()), network.passphrase);
    setTxType(TxType.PREREQ);
    await sendTransaction(signed_restore_tx);
  }

  async function sendTransaction(transaction: Transaction): Promise<boolean> {
    let send_tx_response = await stellarRpc.sendTransaction(transaction);
    let curr_time = Date.now();

    // Attempt to send the transaction and poll for the result
    while (send_tx_response.status !== 'PENDING' && Date.now() - curr_time < 5000) {
      await new Promise((resolve) => setTimeout(resolve, 1000));
      send_tx_response = await stellarRpc.sendTransaction(transaction);
    }
    if (send_tx_response.status !== 'PENDING') {
      let error = parseError(send_tx_response);
      console.error('Failed to send transaction: ', send_tx_response.hash, error);
      setFailureMessage(ContractErrorType[error.type]);
      setTxStatus(TxStatus.FAIL);
      return false;
    }

    curr_time = Date.now();
    let get_tx_response = await stellarRpc.getTransaction(send_tx_response.hash);
    while (get_tx_response.status === 'NOT_FOUND' && Date.now() - curr_time < 30000) {
      await new Promise((resolve) => setTimeout(resolve, 1000));
      get_tx_response = await stellarRpc.getTransaction(send_tx_response.hash);
    }

    if (get_tx_response.status === 'NOT_FOUND') {
      console.error('Unable to validate transaction success: ', get_tx_response.txHash);
      setFailureMessage(
        'The transaction could have been accepted by the network, but we were unable to verify.'
      );
      setTxStatus(TxStatus.FAIL);
      return false;
    }

    let hash = bytesToHex(transaction.hash());
    setTxHash(hash);
    if (get_tx_response.status === 'SUCCESS') {
      console.log('Successfully submitted transaction: ', hash);
      // stall for a bit to ensure data propagates to horizon
      await new Promise((resolve) => setTimeout(resolve, 500));
      setTxStatus(TxStatus.SUCCESS);
      return true;
    } else {
      let error = parseError(get_tx_response);
      console.error(`Transaction failed: `, hash, error);
      setFailureMessage(ContractErrorType[error.type]);
      setTxStatus(TxStatus.FAIL);
      return false;
    }
  }

  async function simulateTransaction(
    transaction: Transaction
  ): Promise<rpc.Api.SimulateTransactionResponse> {
    try {
      setLoading(true);
      const simulation = await stellarRpc.simulateTransaction(transaction);
      setLoading(false);
      return simulation;
    } catch (e) {
      setLoading(false);
      throw e;
    }
  }

  async function simulateOperation(
    operation: xdr.Operation
  ): Promise<rpc.Api.SimulateTransactionResponse> {
    const account = await stellarRpc.getAccount(walletAddress);
    const transaction = new TransactionBuilder(account, {
      networkPassphrase: network.passphrase,
      fee: txInclusionFee.fee,
      timebounds: { minTime: 0, maxTime: Math.floor(Date.now() / 1000) + 2 * 60 * 1000 },
    })
      .addOperation(operation)
      .build();
    return await simulateTransaction(transaction);
  }

  async function invokeSorobanOperation<T>(
    operation: xdr.Operation,
    surfaceRestore: boolean = false
  ): Promise<rpc.Api.SimulateTransactionResponse | undefined> {
    try {
      const account = await stellarRpc.getAccount(walletAddress);
      const tx_builder = new TransactionBuilder(account, {
        networkPassphrase: network.passphrase,
        fee: txInclusionFee.fee,
        timebounds: { minTime: 0, maxTime: Math.floor(Date.now() / 1000) + 2 * 60 * 1000 },
      }).addOperation(operation);
      const transaction = tx_builder.build();
      const simResponse = await simulateTransaction(transaction);
      if (surfaceRestore && rpc.Api.isSimulationRestore(simResponse)) {
        return simResponse;
      }
      const assembled_tx = rpc.assembleTransaction(transaction, simResponse).build();
      const padded_tx = addSorobanInstructionLeeway(assembled_tx);
      const extended_tx = addReflectorEntries(padded_tx.toXdr());
      console.log('Sending transaction to wallet: ', extended_tx);
      const signedTx = await sign(extended_tx);
      const tx = new Transaction(signedTx, network.passphrase);
      await sendTransaction(tx);
    } catch (e: any) {
      console.error('Unknown error submitting transaction: ', e);
      setFailureMessage(e?.message);
      setTxStatus(TxStatus.FAIL);
    }
  }

  function clearLastTx() {
    setTxStatus(TxStatus.NONE);
    setTxHash(undefined);
    setTxFailure(undefined);
    setTxType(TxType.CONTRACT);
  }

  //********** Pool Functions ***********/

  /**
   * Submit a request to the pool
   * @param poolMeta - The metadata for the pool
   * @param submitArgs - The "submit" function args
   * @param sim - "true" if simulating the transaction, "false" if submitting
   * @returns The Positions, or undefined
   */
  async function poolSubmit(
    poolMeta: PoolMeta,
    submitArgs: SubmitArgs,
    sim: boolean
  ): Promise<rpc.Api.SimulateTransactionResponse | undefined> {
    if (connected) {
      const pool =
        poolMeta.version === Version.V3
          ? new PoolContractV3(poolMeta.id)
          : new PoolContractV2(poolMeta.id);
      const operation = xdr.Operation.fromXdr(pool.submit(submitArgs), 'base64');
      if (sim) {
        return await simulateOperation(operation);
      }
      await invokeSorobanOperation<Positions>(operation);
      cleanPoolCache(poolMeta.id);
      cleanWalletCache();
    }
  }

  /**
   * Claim emissions from the pool
   * @param poolMeta - The metadata for the pool
   * @param claimArgs - The "claim" function args
   * @param sim - "true" if simulating the transaction, "false" if submitting
   * @returns The Positions, or undefined
   */
  async function poolClaim(
    poolMeta: PoolMeta,
    claimArgs: PoolClaimArgs,
    sim: boolean
  ): Promise<rpc.Api.SimulateTransactionResponse | undefined> {
    if (connected) {
      const pool =
        poolMeta.version === Version.V3
          ? new PoolContractV3(poolMeta.id)
          : new PoolContractV2(poolMeta.id);
      const operation = xdr.Operation.fromXdr(pool.claim(claimArgs), 'base64');
      if (sim) {
        return await simulateOperation(operation);
      }
      await invokeSorobanOperation(operation);
      cleanPoolCache(poolMeta.id);
      cleanWalletCache();
    }
  }

  //********** Backstop Functions ***********/

  /**
   * Execute an deposit against the backstop
   * @param poolMeta - The metadata for the pool
   * @param args - The args of the deposit
   * @param sim - "true" if simulating the transaction, "false" if submitting
   * @returns The Positions, or undefined
   */
  async function backstopDeposit(
    poolMeta: PoolMeta,
    args: BackstopActionArgs,
    sim: boolean
  ): Promise<rpc.Api.SimulateTransactionResponse | undefined> {
    if (connected) {
      const operationString =
        poolMeta.version === Version.V3
          ? new BackstopContractV3(BACKSTOP_IDS[Version.V3]).deposit(
              args as TierBackstopActionArgsV3
            )
          : usesV2Backstop(poolMeta)
          ? new BackstopContractV2(backstopV2Id(poolMeta)).deposit(args as PoolBackstopActionArgs)
          : new BackstopContractV1(BACKSTOP_IDS[Version.V1]).deposit(
              args as PoolBackstopActionArgs
            );
      const operation = xdr.Operation.fromXdr(operationString, 'base64');
      if (sim) {
        return await simulateOperation(operation);
      }
      await invokeSorobanOperation(operation);
      if (typeof args.pool_address === 'string') {
        cleanBackstopPoolCache(args.pool_address);
      } else {
        cleanBackstopPoolCache(args.pool_address.toString());
      }
      cleanWalletCache();
    }
  }

  /**
   * Execute an withdraw against the backstop
   * @param poolMeta - The metadata for the pool
   * @param args - The args of the withdraw
   * @param sim - "true" if simulating the transaction, "false" if submitting
   * @returns The Positions, or undefined
   */
  async function backstopWithdraw(
    poolMeta: PoolMeta,
    args: BackstopActionArgs,
    sim: boolean
  ): Promise<rpc.Api.SimulateTransactionResponse | undefined> {
    if (connected) {
      const operationString =
        poolMeta.version === Version.V3
          ? new BackstopContractV3(BACKSTOP_IDS[Version.V3]).withdraw({
              ...(args as TierBackstopActionArgsV3),
              to: args.from,
            })
          : usesV2Backstop(poolMeta)
          ? new BackstopContractV2(backstopV2Id(poolMeta)).withdraw(args as PoolBackstopActionArgs)
          : new BackstopContractV1(BACKSTOP_IDS[Version.V1]).withdraw(
              args as PoolBackstopActionArgs
            );
      const operation = xdr.Operation.fromXdr(operationString, 'base64');
      if (sim) {
        return await simulateOperation(operation);
      }
      await invokeSorobanOperation(operation);
      if (typeof args.pool_address === 'string') {
        cleanBackstopPoolCache(args.pool_address);
      } else {
        cleanBackstopPoolCache(args.pool_address.toString());
      }
      cleanWalletCache();
    }
  }

  /**
   * Execute an queue withdrawal against the backstop
   * @param poolMeta - The metadata for the pool
   * @param args - The args of the queue withdrawal
   * @param sim - "true" if simulating the transaction, "false" if submitting
   * @returns The Positions, or undefined
   */
  async function backstopQueueWithdrawal(
    poolMeta: PoolMeta,
    args: BackstopActionArgs,
    sim: boolean
  ): Promise<rpc.Api.SimulateTransactionResponse | undefined> {
    if (connected) {
      const operationString =
        poolMeta.version === Version.V3
          ? new BackstopContractV3(BACKSTOP_IDS[Version.V3]).queueWithdrawal(
              args as TierBackstopActionArgsV3
            )
          : usesV2Backstop(poolMeta)
          ? new BackstopContractV2(backstopV2Id(poolMeta)).queueWithdrawal(
              args as PoolBackstopActionArgs
            )
          : new BackstopContractV1(BACKSTOP_IDS[Version.V1]).queueWithdrawal(
              args as PoolBackstopActionArgs
            );
      const operation = xdr.Operation.fromXdr(operationString, 'base64');
      if (sim) {
        return await simulateOperation(operation);
      }
      await invokeSorobanOperation(operation);
      if (typeof args.pool_address === 'string') {
        cleanBackstopPoolCache(args.pool_address);
      } else {
        cleanBackstopPoolCache(args.pool_address.toString());
      }
    }
  }

  /**
   * Execute an dequeue withdrawal against the backstop
   * @param poolMeta - The metadata for the pool
   * @param args - The args of the queue withdrawal
   * @param sim - "true" if simulating the transaction, "false" if submitting
   * @returns The Positions, or undefined
   */
  async function backstopDequeueWithdrawal(
    poolMeta: PoolMeta,
    args: BackstopActionArgs,
    sim: boolean
  ): Promise<rpc.Api.SimulateTransactionResponse | undefined> {
    if (connected) {
      const operationString =
        poolMeta.version === Version.V3
          ? new BackstopContractV3(BACKSTOP_IDS[Version.V3]).dequeueWithdrawal(
              args as TierBackstopActionArgsV3
            )
          : usesV2Backstop(poolMeta)
          ? new BackstopContractV2(backstopV2Id(poolMeta)).dequeueWithdrawal(
              args as PoolBackstopActionArgs
            )
          : new BackstopContractV1(BACKSTOP_IDS[Version.V1]).dequeueWithdrawal(
              args as PoolBackstopActionArgs
            );
      const operation = xdr.Operation.fromXdr(operationString, 'base64');
      if (sim) {
        return await simulateOperation(operation);
      }
      await invokeSorobanOperation(operation);
      if (typeof args.pool_address === 'string') {
        cleanBackstopPoolCache(args.pool_address);
      } else {
        cleanBackstopPoolCache(args.pool_address.toString());
      }
    }
  }

  /**
   * Claim emissions from the backstop
   * @param poolMeta - The metadata for the pool
   * @param claimArgs - The "claim" function args
   * @param sim - "true" if simulating the transaction, "false" if submitting
   * @returns The claimed amount
   */
  async function backstopClaim(
    poolMeta: PoolMeta,
    claimArgs: BackstopClaimV1Args | BackstopClaimV2Args | BackstopClaimArgsV3,
    sim: boolean
  ): Promise<rpc.Api.SimulateTransactionResponse | undefined> {
    if (connected) {
      let operation = '';
      if (poolMeta.version === Version.V3) {
        operation = new BackstopContractV3(BACKSTOP_IDS[Version.V3]).claim(
          claimArgs as BackstopClaimArgsV3
        );
      } else if (usesV2Backstop(poolMeta)) {
        operation = new BackstopContractV2(backstopV2Id(poolMeta)).claim(
          claimArgs as BackstopClaimV2Args
        );
      } else {
        operation = new BackstopContractV1(BACKSTOP_IDS[Version.V1]).claim(
          claimArgs as BackstopClaimV1Args
        );
      }
      if (sim) {
        return await simulateOperation(xdr.Operation.fromXdr(operation, 'base64'));
      }
      await invokeSorobanOperation(xdr.Operation.fromXdr(operation, 'base64'));
      if (typeof claimArgs.pool_addresses[0] === 'string') {
        cleanBackstopPoolCache(claimArgs.pool_addresses[0]);
      } else {
        cleanBackstopPoolCache(claimArgs.pool_addresses[0].toString());
      }
      cleanBackstopCache();
      cleanWalletCache();
    }
  }

  /** Claim the connected wallet's currently vested BLNT backfill allocation. */
  async function backfillClaim(
    user: string,
    sim: boolean
  ): Promise<rpc.Api.SimulateTransactionResponse | undefined> {
    if (connected && BLNT_BACKFILL_ID !== '') {
      const operation = buildClaimBackfillOperation(BLNT_BACKFILL_ID, user);
      if (sim) {
        return await simulateOperation(operation);
      }
      await invokeSorobanOperation(operation);
      cleanWalletCache();
    }
  }

  /** Claim the connected wallet's currently vested contributor grant. */
  async function contributorGrantClaim(
    user: string,
    sim: boolean
  ): Promise<rpc.Api.SimulateTransactionResponse | undefined> {
    if (connected && BLNT_BACKFILL_ID !== '') {
      const operation = buildClaimGrantOperation(BLNT_BACKFILL_ID, user);
      if (sim) {
        return await simulateOperation(operation);
      }
      await invokeSorobanOperation(operation);
      cleanWalletCache();
    }
  }

  /** Claim the connected wallet's currently vested lockup-remediation allocation. */
  async function lockupBackfillClaim(
    user: string,
    sim: boolean
  ): Promise<rpc.Api.SimulateTransactionResponse | undefined> {
    if (connected && BLNT_LOCKUP_BACKFILL_ID !== '') {
      const operation = buildClaimLockupBackfillOperation(BLNT_LOCKUP_BACKFILL_ID, user);
      if (sim) {
        return await simulateOperation(operation);
      }
      await invokeSorobanOperation(operation);
      cleanWalletCache();
    }
  }

  /** Claim the connected wallet's currently vested supplemental contributor grant. */
  async function supplementalBackfillClaim(
    user: string,
    sim: boolean
  ): Promise<rpc.Api.SimulateTransactionResponse | undefined> {
    if (connected && BLNT_SUPPLEMENTAL_BACKFILL_ID !== '') {
      const operation = buildClaimLockupBackfillOperation(BLNT_SUPPLEMENTAL_BACKFILL_ID, user);
      if (sim) {
        return await simulateOperation(operation);
      }
      await invokeSorobanOperation(operation);
      cleanWalletCache();
    }
  }

  /** Approve a backfill contract to pull future vested funding from the owner. */
  async function backfillFundingApprove(
    blntTokenId: string,
    backfillId: string,
    amount: bigint,
    expirationLedger: number,
    sim: boolean
  ): Promise<rpc.Api.SimulateTransactionResponse | undefined> {
    if (connected && BLNT_SUPPLEMENTAL_BACKFILL_ID !== '') {
      const operation = buildApproveBackfillFundingOperation(
        blntTokenId,
        walletAddress,
        backfillId,
        amount,
        expirationLedger
      );
      if (sim) {
        return await simulateOperation(operation);
      }
      await invokeSorobanOperation(operation);
      cleanWalletCache();
    }
  }

  /** Claim the owner's vested contributor grant and atomically fund the supplemental backfill. */
  async function contributorClaimAndFund(
    sim: boolean
  ): Promise<rpc.Api.SimulateTransactionResponse | undefined> {
    if (connected && BLNT_SUPPLEMENTAL_BACKFILL_ID !== '') {
      const operation = buildClaimAndFundOperation(BLNT_SUPPLEMENTAL_BACKFILL_ID);
      if (sim) {
        return await simulateOperation(operation);
      }
      await invokeSorobanOperation(operation);
      cleanWalletCache();
    }
  }

  /** Deposit the manager's available BLNT across both tiers and claim both tiers' emissions. */
  async function backstopManagerDepositAndClaim(
    sim: boolean
  ): Promise<rpc.Api.SimulateTransactionResponse | undefined> {
    if (connected && BLNT_BACKSTOP_MANAGER_HELPER_ID !== '') {
      const operation = buildBackstopManagerDepositAndClaimOperation(
        BLNT_BACKSTOP_MANAGER_HELPER_ID
      );
      if (sim) {
        return await simulateOperation(operation);
      }
      await invokeSorobanOperation(operation);
      cleanBackstopCache();
      cleanWalletCache();
    }
  }

  /**
   * Simulate or submit one backstop manager contract call (or a token transfer
   * into the manager contract), signed by the connected wallet.
   */
  async function backstopManagerInvoke(
    operation: xdr.Operation,
    sim: boolean,
    poolId?: string
  ): Promise<rpc.Api.SimulateTransactionResponse | undefined> {
    if (connected) {
      if (sim) {
        return await simulateOperation(operation);
      }
      const response = await invokeSorobanOperation(operation, true);
      if (response !== undefined && rpc.Api.isSimulationRestore(response)) {
        return response;
      }
      if (poolId === undefined) cleanBackstopCache();
      else cleanBackstopPoolCache(poolId);
      cleanWalletCache();
    }
  }

  async function transferLegacyLpToYsc(
    amount: bigint
  ): Promise<rpc.Api.SimulateTransactionRestoreResponse | undefined> {
    if (
      connected &&
      network.passphrase === Networks.PUBLIC &&
      walletAddress !== YSC_RECOVERY_ADDRESS &&
      amount > BigInt(0)
    ) {
      const operation = buildLegacyLpReturnOperation(walletAddress, amount);
      const response = await invokeSorobanOperation(operation, true);
      if (response !== undefined && rpc.Api.isSimulationRestore(response)) {
        return response;
      }
      cleanWalletCache();
    }
  }

  /** Burn one legacy BLND for each pre-funded BLNT sent to the connected wallet. */
  async function backfillSwapBlndForBlnt(
    user: string,
    blntAmount: bigint,
    sim: boolean
  ): Promise<rpc.Api.SimulateTransactionResponse | undefined> {
    if (connected && BLNT_BACKFILL_ID !== '') {
      const operation = buildSwapBlndForBlntOperation(BLNT_BACKFILL_ID, user, blntAmount);
      if (sim) {
        return await simulateOperation(operation);
      }
      await invokeSorobanOperation(operation);
      cleanWalletCache();
    }
  }

  /**
   * Execute a single sided deposit against a comet pool
   * @param cometPoolId - The comet pool id
   * @param args - The args of the deposit
   * @param sim - "true" if simulating the transaction, "false" if submitting
   * @returns The simulated transaction response, or undefined
   */
  async function cometSingleSidedDeposit(
    cometPoolId: string,
    args: CometSingleSidedDepositArgs,
    sim: boolean
  ): Promise<rpc.Api.SimulateTransactionResponse | undefined> {
    try {
      if (connected) {
        let cometClient = new CometClient(cometPoolId);
        const operation = cometClient.depositTokenInGetLPOut(args);
        if (sim) {
          return await simulateOperation(operation);
        }
        await invokeSorobanOperation(operation);
        cleanBackstopCache();
        cleanWalletCache();
      }
    } catch (e) {
      throw e;
    }
  }

  async function cometJoin(
    cometPoolId: string,
    args: CometLiquidityArgs,
    sim: boolean
  ): Promise<rpc.Api.SimulateTransactionResponse | undefined> {
    try {
      if (connected) {
        let cometClient = new CometClient(cometPoolId);
        const operation = cometClient.join(args);
        if (sim) {
          return await simulateOperation(operation);
        }
        await invokeSorobanOperation(operation);
        cleanBackstopCache();
        cleanWalletCache();
      }
    } catch (e) {
      throw e;
    }
  }

  async function cometExit(
    cometPoolId: string,
    args: CometLiquidityArgs,
    sim: boolean
  ): Promise<rpc.Api.SimulateTransactionResponse | undefined> {
    try {
      if (connected) {
        let cometClient = new CometClient(cometPoolId);
        const operation = cometClient.exit(args);
        if (sim) {
          return await simulateOperation(operation);
        }
        await invokeSorobanOperation(operation);
        cleanBackstopCache();
        cleanWalletCache();
      }
    } catch (e) {
      throw e;
    }
  }

  async function createTrustlines(assets: Asset[]) {
    try {
      if (connected) {
        const account = await stellarRpc.getAccount(walletAddress);
        const tx_builder = new TransactionBuilder(account, {
          networkPassphrase: network.passphrase,
          fee: txInclusionFee.fee,
          timebounds: { minTime: 0, maxTime: Math.floor(Date.now() / 1000) + 2 * 60 * 1000 },
        });
        for (let asset of assets) {
          const trustlineOperation = Operation.changeTrust({
            asset: asset,
          });
          tx_builder.addOperation(trustlineOperation);
        }
        const transaction = tx_builder.build();
        const signedTx = await sign(transaction.toXdr());
        const tx = new Transaction(signedTx, network.passphrase);
        setTxType(TxType.PREREQ);
        const result = await sendTransaction(tx);
        if (result) {
          cleanWalletCache();
        }
      }
    } catch (e: any) {
      console.error('Failed to create trustline: ', e);
      setFailureMessage(e?.message);
      setTxStatus(TxStatus.FAIL);
    }
  }

  async function getNetworkDetails() {
    try {
      const freighterApi = await import('@stellar/freighter-api');
      const freighterDetails: any = await freighterApi.getNetworkDetails();
      return {
        rpc: freighterDetails.sorobanRpcUrl,
        passphrase: freighterDetails.networkPassphrase,
        maxConcurrentRequests: network.maxConcurrentRequests,
        horizonUrl: freighterDetails.networkUrl,
      };
    } catch (e) {
      console.error('Failed to get network details from freighter', e);
      return network;
    }
  }

  return (
    <WalletContext.Provider
      value={{
        connected,
        walletAddress,
        txStatus,
        lastTxHash: txHash,
        lastTxFailure: txFailure,
        txType,
        walletId: autoConnect,
        isLoading: loading,
        txInclusionFee,
        connect,
        disconnect,
        refresh,
        clearLastTx,
        restore,
        poolSubmit,
        poolClaim,
        backstopDeposit,
        transferLegacyLpToYsc,
        backstopWithdraw,
        backstopQueueWithdrawal,
        backstopDequeueWithdrawal,
        backstopClaim,
        backfillClaim,
        contributorGrantClaim,
        lockupBackfillClaim,
        supplementalBackfillClaim,
        backfillFundingApprove,
        contributorClaimAndFund,
        backstopManagerDepositAndClaim,
        backstopManagerInvoke,
        backfillSwapBlndForBlnt,
        cometSingleSidedDeposit,
        cometJoin,
        cometExit,
        createTrustlines,
        getNetworkDetails,
        setTxInclusionFee,
      }}
    >
      {children}
    </WalletContext.Provider>
  );
};

export const useWallet = () => {
  const context = useContext(WalletContext);

  if (!context) {
    throw new Error('Component rendered outside the provider tree');
  }

  return context;
};
