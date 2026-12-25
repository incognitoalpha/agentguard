import algosdk from 'algosdk';
import type { PaymentPayloadResult, PaymentRequirements, SchemeNetworkClient } from '@x402/core/types';
import { findDefaultAsset } from '@x402/avm';
import { buildGuardedPaymentGroup } from './group.js';

export type GuardedAvmSchemeConfig = {
  algod: algosdk.Algodv2;
  agentMnemonic: string;
  appId: bigint;
  vaultLsig: algosdk.LogicSigAccount;
  feePayer?: string;
};

/**
 * Custom x402 client scheme. Instead of paying from the agent's own wallet, it
 * produces a three-transaction group where the vault LogicSig only releases
 * USDC if PolicyApp.authorize() runs earlier in the same atomic group.
 */
export class GuardedAvmScheme implements SchemeNetworkClient {
  readonly scheme = 'exact';
  readonly findDefaultAsset = findDefaultAsset;

  constructor(private readonly config: GuardedAvmSchemeConfig) {}

  async createPaymentPayload(
    x402Version: number,
    paymentRequirements: PaymentRequirements,
  ): Promise<PaymentPayloadResult> {
    if (x402Version !== 2) {
      throw new Error(`GuardedAvmScheme only supports x402 version 2, got ${x402Version}`);
    }
    if (paymentRequirements.scheme !== 'exact') {
      throw new Error(`GuardedAvmScheme only supports the exact scheme, got ${paymentRequirements.scheme}`);
    }

    const group = await buildGuardedPaymentGroup({
      algod: this.config.algod,
      agentMnemonic: this.config.agentMnemonic,
      appId: this.config.appId,
      vaultLsig: this.config.vaultLsig,
      paymentRequirements,
      feePayer: this.config.feePayer,
    });

    return {
      x402Version,
      payload: {
        paymentGroup: group.paymentGroup,
        paymentIndex: group.paymentIndex,
      },
    };
  }
}
