from types import SimpleNamespace as NS

from fastapi import HTTPException
import pytest
import web3_services as svc


TREASURY = '0x' + '11' * 20
CONTRACT = '0x' + '22' * 20
CREATOR = '0x' + '33' * 20
TOKEN = '0x' + '44' * 20


def test_testnet_charges_require_exact_pinned_recipient_rate_and_client_review(monkeypatch):
    row = {}
    monkeypatch.setattr(svc, 'registry', lambda _: {'tips': row, 'collectibles': row, 'rewards': row})
    target = NS(address=CONTRACT, functions=NS(treasury=lambda: NS(call=lambda: TREASURY),
                                               rate=lambda: NS(call=lambda: row['test_fee_rate'])))
    def tip(chain=11155111, capability='test-fees-v1'):
        return svc.service_charge(chain, 'tips', target, capability, 10000)
    assert tip() == {}
    row['test_fee_rate'] = 100
    monkeypatch.setattr(svc.config, 'web3_test_fee_treasury', CREATOR)
    with pytest.raises(HTTPException):
        tip()
    monkeypatch.setattr(svc.config, 'web3_test_fee_treasury', TREASURY)
    for bad in (1, 84532, 8453):
        with pytest.raises(HTTPException):
            tip(bad)
    with pytest.raises(HTTPException):
        tip(capability=None)
    assert tip()['total_units'] == '10100'
    assert tip()['service_fee_units'] == '100'
    assert svc.service_charge(11155111, 'rewards', target, 'test-fees-v1', 199, TOKEN)['service_fee_units'] == '1'
    row['test_fee_rate'] = 101
    with pytest.raises(HTTPException):
        tip()
    row['test_fee_rate'] = 10**13
    assert svc.service_charge(11155111, 'collectibles', target, 'test-fees-v1')['total_units'] == str(10**13)


def test_fee_receipt_rejects_wrong_or_duplicate_payment():
    row = NS(address=CREATOR, summary=dict(service_fee_units='100',review_contract=CONTRACT,
             service_fee_recipient=TREASURY, service_fee_asset=TOKEN))
    entry = dict(address=CONTRACT, args=dict(payer=CREATOR,treasury=TREASURY,asset=TOKEN,amount=100))
    target = NS(events=NS(FeePaid=lambda: NS(process_receipt=lambda r,errors:r)))
    svc.verify_service_charge(row, target, [entry])
    for bad in ([],[entry,entry],[dict(entry,address=CREATOR)],
                *([dict(entry,args={**entry['args'], key:value})] for key,value in
                  [('payer',TOKEN),('treasury',CREATOR),('asset',TREASURY),('amount',99)])):
        with pytest.raises(HTTPException):
            svc.verify_service_charge(row, target, bad)
