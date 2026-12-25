import algosdk from 'algosdk';
import type { PaymentRequirements } from '@x402/core/types';

export const AUTHORIZE_SIGNATURE = 'authorize()void';
export const OWNER_WITHDRAW_SIGNATURE = 'owner_withdraw()void';
export const OWNER_WITHDRAW_ALGO_SIGNATURE = 'owner_withdraw_algo()void';

export const AUTHORIZE_SELECTOR = algosdk.ABIMethod.fromSignature(AUTHORIZE_SIGNATURE).getSelector();
export const OWNER_WITHDRAW_SELECTOR = algosdk.ABIMethod.fromSignature(OWNER_WITHDRAW_SIGNATURE).getSelector();
export const OWNER_WITHDRAW_ALGO_SELECTOR = algosdk.ABIMethod.fromSignature(OWNER_WITHDRAW_ALGO_SIGNATURE).getSelector();

/**
 * BoxMap key for `allow: BoxMap[arc4.Address, arc4.Bool]` in PolicyApp:
 * the literal prefix `allow:` followed by the 32-byte address.
 */
export function allowBoxName(receiver: string): Uint8Array {
  const prefix = new TextEncoder().encode('allow:');
  const publicKey = algosdk.decodeAddress(receiver).publicKey;
  const name = new Uint8Array(prefix.length + publicKey.length);
  name.set(prefix, 0);
  name.set(publicKey, prefix.length);
  return name;
}

export function allowBoxReference(appId: bigint, receiver: string): { appIndex: bigint; name: Uint8Array } {
  return { appIndex: appId, name: allowBoxName(receiver) };
}

export type GuardedGroupConfig = {
  algod: algosdk.Algodv2;
  agentMnemonic: string;
  appId: bigint;
  vaultLsig: algosdk.LogicSigAccount;
  paymentRequirements: Pick<PaymentRequirements, 'amount' | 'asset' | 'payTo' | 'extra'>;
  feePayer?: string;
};

export type GuardedGroup = {
  feePayer: string;
  vault: string;
  feeTxn: algosdk.Transaction;
  appCallTxn: algosdk.Transaction;
  paymentTxn: algosdk.Transaction;
  signedAppCall: { txID: string; blob: Uint8Array };
  signedPayment: { txID: string; blob: Uint8Array };
  paymentGroup: [string, string, string];
  paymentIndex: 2;
  totalFee: bigint;
};

/**
 * Builds the AgentGuard three-transaction x402 payment group:
 *   0: fee payer payment (amount 0, pays the pooled fee) - left unsigned for facilitator
 *   1: PolicyApp.authorize() NoOp call (fee 0) - signed by agent key
 *   2: USDC asset transfer vault -> seller (fee 0) - signed by vault LogicSig
 */
export async function buildGuardedPaymentGroup(config: GuardedGroupConfig): Promise<GuardedGroup> {
  const requirements = config.paymentRequirements;
  const feePayer = config.feePayer ?? (requirements.extra?.feePayer as string | undefined);
  if (!feePayer) {
    throw new Error('Payment requirements did not include extra.feePayer from the facilitator');
  }
  if (!requirements.asset || !/^\d+$/.test(requirements.asset)) {
    throw new Error(`Expected a numeric ASA id in payment requirements, got ${JSON.stringify(requirements.asset)}`);
  }

  const params = await config.algod.getTransactionParams().do();
  const agent = algosdk.mnemonicToSecretKey(config.agentMnemonic);
  const vault = config.vaultLsig.address().toString();
  const minFee = BigInt(params.minFee ?? 1000n);
  const groupSize = 3n;
  const totalFee = minFee * groupSize;

  const zeroFeeParams = { ...params, fee: 0n, flatFee: true };
  const feePayerParams = { ...params, fee: totalFee, flatFee: true };
  const stamp = Date.now();

  const feeTxn = algosdk.makePaymentTxnWithSuggestedParamsFromObject({
    sender: feePayer,
    receiver: feePayer,
    amount: 0n,
    suggestedParams: feePayerParams,
    note: new TextEncoder().encode(`x402-fee-payer-${stamp}`),
  });

  const appCallTxn = algosdk.makeApplicationNoOpTxnFromObject({
    sender: agent.addr.toString(),
    appIndex: config.appId,
    appArgs: [AUTHORIZE_SELECTOR],
    boxes: [allowBoxReference(config.appId, requirements.payTo)],
    suggestedParams: zeroFeeParams,
    note: new TextEncoder().encode(`x402-authorize-${stamp}`),
  });

  const paymentTxn = algosdk.makeAssetTransferTxnWithSuggestedParamsFromObject({
    sender: vault,
    receiver: requirements.payTo,
    assetIndex: BigInt(requirements.asset),
    amount: BigInt(requirements.amount),
    suggestedParams: zeroFeeParams,
    note: new TextEncoder().encode(`x402-payment-v2-${stamp}`),
  });

  algosdk.assignGroupID([feeTxn, appCallTxn, paymentTxn]);

  const signedAppCall = algosdk.signTransaction(appCallTxn, agent.sk);
  const signedPayment = algosdk.signLogicSigTransactionObject(paymentTxn, config.vaultLsig);

  const paymentGroup: [string, string, string] = [
    Buffer.from(algosdk.encodeUnsignedTransaction(feeTxn)).toString('base64'),
    Buffer.from(signedAppCall.blob).toString('base64'),
    Buffer.from(signedPayment.blob).toString('base64'),
  ];

  return {
    feePayer,
    vault,
    feeTxn,
    appCallTxn,
    paymentTxn,
    signedAppCall: { txID: signedAppCall.txID, blob: signedAppCall.blob },
    signedPayment: { txID: signedPayment.txID, blob: signedPayment.blob },
    paymentGroup,
    paymentIndex: 2,
    totalFee,
  };
}
