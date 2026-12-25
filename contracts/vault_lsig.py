from algopy import (
    Account,
    Application,
    Asset,
    OnCompleteAction,
    TemplateVar,
    TransactionType,
    Txn,
    UInt64,
    arc4,
    gtxn,
    logicsig,
)


@logicsig(name="vault_lsig")
def vault_lsig() -> bool:
    app_id = TemplateVar[UInt64]("APP_ID")
    usdc_asa_id = TemplateVar[UInt64]("USDC_ASA_ID")
    authorize_selector = arc4.arc4_signature("authorize()void")
    owner_withdraw_selector = arc4.arc4_signature("owner_withdraw()void")
    owner_withdraw_algo_selector = arc4.arc4_signature("owner_withdraw_algo()void")

    # ALGO withdrawal path: the only payment this LogicSig ever signs. It must
    # be preceded by the owner's owner_withdraw_algo() call on the fixed app,
    # which enforces that the receiver is the owner and the sender is the owner.
    if Txn.type_enum == TransactionType.Payment:
        assert Txn.fee == 0, "vault fee must be zero"
        assert Txn.rekey_to == Account(), "rekey not allowed"
        assert Txn.close_remainder_to == Account(), "close remainder not allowed"
        assert Txn.amount > 0, "amount is zero"
        assert Txn.group_index > 0, "missing preceding app call"
        prev = gtxn.Transaction(Txn.group_index - 1)
        assert prev.type == TransactionType.ApplicationCall, "previous txn must be app call"
        assert prev.app_id == Application(app_id), "previous txn must call PolicyApp"
        assert prev.on_completion == OnCompleteAction.NoOp, "previous txn must be NoOp"
        assert prev.num_app_args >= 1, "missing method selector"
        assert prev.app_args(0) == owner_withdraw_algo_selector, "wrong method selector"
        return True

    # Common safety checks for every vault-signed USDC asset transfer.
    assert Txn.type_enum == TransactionType.AssetTransfer, "only asset transfers and owner ALGO withdrawal"
    assert Txn.fee == 0, "vault fee must be zero"
    assert Txn.rekey_to == Account(), "rekey not allowed"
    assert Txn.asset_close_to == Account(), "asset close not allowed"
    assert Txn.asset_sender == Account(), "asset sender must be zero"
    assert Txn.xfer_asset == Asset(usdc_asa_id), "wrong asset"

    # Opt-in path: zero-amount transfer from the vault to itself.
    if Txn.asset_amount == 0:
        return Txn.asset_receiver == Txn.sender

    # Payment / USDC withdrawal path: the previous transaction must be a NoOp
    # call to the fixed PolicyApp with an allowed selector.
    assert Txn.group_index > 0, "missing preceding app call"
    prev = gtxn.Transaction(Txn.group_index - 1)
    assert prev.type == TransactionType.ApplicationCall, "previous txn must be app call"
    assert prev.app_id == Application(app_id), "previous txn must call PolicyApp"
    assert prev.on_completion == OnCompleteAction.NoOp, "previous txn must be NoOp"
    assert prev.num_app_args >= 1, "missing method selector"
    assert prev.app_args(0) == authorize_selector or prev.app_args(0) == owner_withdraw_selector, "wrong method selector"
    return True
