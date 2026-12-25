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

    # Common safety checks for every vault-signed asset transfer.
    assert Txn.type_enum == TransactionType.AssetTransfer
    assert Txn.fee == 0
    assert Txn.rekey_to == Account()
    assert Txn.asset_close_to == Account()
    assert Txn.asset_sender == Account()
    assert Txn.xfer_asset == Asset(usdc_asa_id)

    # Opt-in path: zero-amount transfer from the vault to itself.
    if Txn.asset_amount == 0:
        return Txn.asset_receiver == Txn.sender

    # Payment / withdrawal path: the previous transaction must be a NoOp call
    # to the fixed PolicyApp with an allowed selector.
    assert Txn.group_index > 0
    prev = gtxn.Transaction(Txn.group_index - 1)
    assert prev.type == TransactionType.ApplicationCall
    assert prev.app_id == Application(app_id)
    assert prev.on_completion == OnCompleteAction.NoOp
    assert prev.num_app_args >= 1
    assert prev.app_args(0) == authorize_selector or prev.app_args(0) == owner_withdraw_selector
    return True
