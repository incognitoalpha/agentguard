from algopy import (
    ARC4Contract,
    Account,
    BoxMap,
    Global,
    GlobalState,
    Txn,
    UInt64,
    arc4,
    gtxn,
)
from algopy.arc4 import abimethod


class PolicyApp(ARC4Contract):
    """On-chain spending policy for the AgentGuard vault.

    Only the agent can call authorize() to release USDC from the vault to an
    allow-listed recipient within the per-transaction and daily caps before the
    policy expires. The owner can edit the policy, pause it, manage recipients
    and withdraw USDC or ALGO from the vault at any time.
    """

    owner: GlobalState[Account]
    agent: GlobalState[Account]
    vault: GlobalState[Account]
    asset_id: GlobalState[UInt64]
    per_tx_cap: GlobalState[UInt64]
    daily_cap: GlobalState[UInt64]
    spent_today: GlobalState[UInt64]
    day_index: GlobalState[UInt64]
    expiry_ts: GlobalState[UInt64]
    paused: GlobalState[UInt64]
    allow: BoxMap[arc4.Address, arc4.Bool]

    def __init__(self) -> None:
        self.owner = GlobalState[Account](Account())
        self.agent = GlobalState[Account](Account())
        self.vault = GlobalState[Account](Account())
        self.asset_id = GlobalState[UInt64](UInt64(0))
        self.per_tx_cap = GlobalState[UInt64](UInt64(0))
        self.daily_cap = GlobalState[UInt64](UInt64(0))
        self.spent_today = GlobalState[UInt64](UInt64(0))
        self.day_index = GlobalState[UInt64](UInt64(0))
        self.expiry_ts = GlobalState[UInt64](UInt64(0))
        self.paused = GlobalState[UInt64](UInt64(0))
        self.allow = BoxMap(arc4.Address, arc4.Bool, key_prefix=b"allow:")

    def clear_state_program(self) -> bool:
        # ClearState is never needed: there is no local state and the app must
        # not be deletable through a ClearState call.
        return False

    @abimethod(create="require")
    def create(self, owner: Account, agent: Account, asset_id: UInt64) -> None:
        assert owner != Account(), "owner is zero"
        assert agent != Account(), "agent is zero"
        assert asset_id > 0, "asset id is zero"
        self.owner.value = owner
        self.agent.value = agent
        self.asset_id.value = asset_id

    @abimethod()
    def set_vault(self, vault: Account) -> None:
        assert Txn.sender == self.owner.value, "owner only"
        assert self.vault.value == Account(), "vault already set"
        assert vault != Account(), "vault is zero"
        self.vault.value = vault

    @abimethod()
    def set_policy(self, per_tx_cap: UInt64, daily_cap: UInt64, expiry_ts: UInt64) -> None:
        assert Txn.sender == self.owner.value, "owner only"
        self.per_tx_cap.value = per_tx_cap
        self.daily_cap.value = daily_cap
        self.expiry_ts.value = expiry_ts

    @abimethod()
    def add_recipient(self, recipient: arc4.Address) -> None:
        assert Txn.sender == self.owner.value, "owner only"
        assert recipient != arc4.Address(), "recipient is zero"
        self.allow[recipient] = arc4.Bool(True)

    @abimethod()
    def remove_recipient(self, recipient: arc4.Address) -> None:
        assert Txn.sender == self.owner.value, "owner only"
        assert recipient in self.allow, "recipient not allowed"
        del self.allow[recipient]

    @abimethod()
    def set_paused(self, paused: arc4.Bool) -> None:
        assert Txn.sender == self.owner.value, "owner only"
        self.paused.value = UInt64(1) if paused.native else UInt64(0)

    @abimethod()
    def authorize(self) -> None:
        assert Txn.sender == self.agent.value, "sender is not agent"
        assert self.paused.value == 0, "policy is paused"
        assert Global.latest_timestamp < self.expiry_ts.value, "policy expired"
        assert self.vault.value != Account(), "vault not set"

        nxt = gtxn.AssetTransferTransaction(Txn.group_index + 1)
        assert nxt.xfer_asset.id == self.asset_id.value, "wrong asset"
        assert nxt.sender == self.vault.value, "sender is not vault"
        assert nxt.asset_amount > 0, "amount is zero"
        assert nxt.asset_amount <= self.per_tx_cap.value, "amount above per-tx cap"
        assert arc4.Address(nxt.asset_receiver) in self.allow, "recipient not allowed"

        # Daily cap resets at 00:00 UTC (not a rolling 24h window).
        day = Global.latest_timestamp // UInt64(86_400)
        if day != self.day_index.value:
            self.spent_today.value = UInt64(0)
            self.day_index.value = day

        assert self.spent_today.value <= self.daily_cap.value, "daily cap exceeded"
        assert nxt.asset_amount <= self.daily_cap.value - self.spent_today.value, "daily cap exceeded"
        self.spent_today.value += nxt.asset_amount

    @abimethod()
    def owner_withdraw(self) -> None:
        assert Txn.sender == self.owner.value, "owner only"
        assert self.vault.value != Account(), "vault not set"
        nxt = gtxn.AssetTransferTransaction(Txn.group_index + 1)
        assert nxt.sender == self.vault.value, "sender is not vault"
        assert nxt.xfer_asset.id == self.asset_id.value, "wrong asset"
        assert nxt.asset_receiver == self.owner.value, "withdraw receiver must be owner"
        assert nxt.asset_amount > 0, "amount is zero"
        assert nxt.asset_close_to == Account(), "asset close not allowed"
        assert nxt.asset_sender == Account(), "asset sender must be zero"

    @abimethod()
    def owner_withdraw_algo(self) -> None:
        assert Txn.sender == self.owner.value, "owner only"
        assert self.vault.value != Account(), "vault not set"
        nxt = gtxn.PaymentTransaction(Txn.group_index + 1)
        assert nxt.sender == self.vault.value, "sender is not vault"
        assert nxt.receiver == self.owner.value, "withdraw receiver must be owner"
        assert nxt.amount > 0, "amount is zero"
        assert nxt.fee == 0, "vault fee must be zero"
        assert nxt.rekey_to == Account(), "rekey not allowed"
        assert nxt.close_remainder_to == Account(), "close remainder not allowed"
