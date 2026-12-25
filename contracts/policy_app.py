from algopy import ARC4Contract, Account, GlobalState, Txn, UInt64, gtxn, arc4
from algopy.arc4 import abimethod


class PolicyApp(ARC4Contract):
    """Gate 0 stub: requires a grouped authorize() call before the vault pays."""

    owner: GlobalState[Account]
    agent: GlobalState[Account]
    vault: GlobalState[Account]
    asset_id: GlobalState[UInt64]
    spent: GlobalState[UInt64]

    def __init__(self) -> None:
        self.owner = GlobalState[Account](Account())
        self.agent = GlobalState[Account](Account())
        self.vault = GlobalState[Account](Account())
        self.asset_id = GlobalState[UInt64](UInt64(0))
        self.spent = GlobalState[UInt64](UInt64(0))

    @abimethod(create="require")
    def create(self, owner: Account, agent: Account, asset_id: UInt64) -> None:
        self.owner.value = owner
        self.agent.value = agent
        self.asset_id.value = asset_id

    @abimethod()
    def set_vault(self, vault: Account) -> None:
        assert Txn.sender == self.owner.value
        assert self.vault.value == Account()
        self.vault.value = vault

    @abimethod()
    def authorize(self) -> None:
        assert Txn.sender == self.agent.value
        assert self.vault.value != Account()
        nxt = gtxn.AssetTransferTransaction(Txn.group_index + 1)
        assert nxt.sender == self.vault.value
        assert nxt.xfer_asset.id == self.asset_id.value
        assert nxt.asset_amount > 0
        self.spent.value += nxt.asset_amount

    @abimethod()
    def owner_withdraw(self) -> None:
        assert Txn.sender == self.owner.value
        assert self.vault.value != Account()
        nxt = gtxn.AssetTransferTransaction(Txn.group_index + 1)
        assert nxt.sender == self.vault.value
        assert nxt.asset_receiver == self.owner.value
