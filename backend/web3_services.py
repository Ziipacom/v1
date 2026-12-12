"""Server-side reads and encoding only. No wallet private keys or transaction signing."""
from functools import lru_cache
from pathlib import Path
import hashlib
import json
import re

import httpx
from fastapi import HTTPException
from pydantic_settings import BaseSettings, SettingsConfigDict
from web3 import Web3
from multiformats import CID

ROOT = Path(__file__).resolve().parent
ZERO = '0x0000000000000000000000000000000000000000'


class Web3Settings(BaseSettings):
    web3_enable_local: bool = False
    web3_base_rpc: str = 'https://sepolia.base.org'
    web3_sepolia_rpc: str = 'https://ethereum-sepolia-rpc.publicnode.com'
    web3_local_rpc: str = 'http://127.0.0.1:8545'
    web3_public_origin: str = 'http://localhost:8082'
    web3_registry: str = str(ROOT / '.local' / 'web3-deployments.json')
    web3_registry_json: str = ''
    web3_test_fee_treasury: str = ''
    ipfs_api_url: str = 'http://127.0.0.1:56001'
    ipfs_public: bool = False
    pinata_jwt: str = ''
    model_config = SettingsConfigDict(env_file='.env', extra='ignore')


config = Web3Settings()


def chains():
    result = [dict(id=84532, name='Base Sepolia', currency='ETH', explorer='https://sepolia.basescan.org', confirmations=2),
              dict(id=11155111, name='Ethereum Sepolia', currency='ETH', explorer='https://sepolia.etherscan.io', confirmations=2)]
    if config.web3_enable_local:
        result.append(dict(id=31337, name='Ziipa Local', currency='ETH', explorer='', confirmations=1))
    return result


def chain_info(chain_id):
    for c in chains():
        if c['id'] == chain_id:
            return c
    raise HTTPException(422, 'Only the configured test networks are supported. Mainnet is disabled.')


def registry(chain_id):
    chain_info(chain_id)
    try:
        document = json.loads(config.web3_registry_json) if config.web3_registry_json else json.loads(Path(config.web3_registry).read_text())
        return document[str(chain_id)]
    except (OSError, ValueError, KeyError):
        return {}


@lru_cache
def abi(name):
    return json.loads((ROOT / 'abi' / f'{name}.json').read_text())


def address(value):
    if not Web3.is_address(value) or value.lower() == ZERO:
        raise HTTPException(422, 'Enter a valid, non-zero EVM wallet address.')
    return Web3.to_checksum_address(value)


def rpc(chain_id):
    chain_info(chain_id)
    url = {84532: config.web3_base_rpc, 11155111: config.web3_sepolia_rpc, 31337: config.web3_local_rpc}[chain_id]
    w3 = Web3(Web3.HTTPProvider(url, request_kwargs={'timeout': 8}))
    try:
        if w3.eth.chain_id != chain_id:
            raise HTTPException(503, 'RPC network mismatch; transactions are disabled.')
    except HTTPException:
        raise
    except Exception:
        raise HTTPException(503, 'Blockchain RPC is unavailable. No transaction was sent.')
    return w3


def contract(w3, chain_id, kind):
    row = registry(chain_id).get(kind)
    if not row:
        raise HTTPException(503, 'Ziipa contracts have not been deployed on this test network yet.')
    addr = address(row['address'])
    code = w3.eth.get_code(addr)
    if not code or Web3.to_hex(Web3.keccak(code)).lower() != row.get('code_hash', '').lower():
        raise HTTPException(503, 'Contract code does not match the deployment registry. Transactions are disabled.')
    name = {'collectibles':'ZiipaCollectibles', 'factory':'ZiipaTokenFactory', 'tips':'ZiipaTips', 'rewards':'ZiipaMediaRewards'}[kind]
    if 'test_fee_rate' in row:
        if chain_id not in (31337, 11155111):
            raise HTTPException(503, 'Fee contracts are unavailable on this network.')
        name = name.replace('Ziipa', 'ZiipaFee', 1)
    return w3.eth.contract(address=addr, abi=abi(name))


def service_charge(chain_id, kind, target, review, principal=0, asset=ZERO):
    """Registry opt-in plus independent recipient pin. Existing contracts stay free."""
    row = registry(chain_id).get(kind, {})
    if 'test_fee_rate' not in row:
        return {}
    if chain_id not in (31337, 11155111) or review != 'test-fees-v1':
        raise HTTPException(409, 'This wallet needs an updated fee review.')
    rate = row['test_fee_rate']
    fixed = kind in ('collectibles', 'factory')
    expected = 10**13 if fixed else 100
    treasury = config.web3_test_fee_treasury
    if (type(rate) is not int or rate != expected or not Web3.is_checksum_address(treasury)
            or treasury == ZERO or treasury.lower() == target.address.lower()
            or target.functions.treasury().call().lower() != treasury.lower()
            or target.functions.rate().call() != rate):
        raise HTTPException(503, 'Could not verify the recipient or fee. No transaction prepared.')
    fee = rate if fixed else principal * rate // 10000
    return {'service_fee_units': str(fee), 'service_fee_asset': asset, 'service_fee_recipient': treasury,
            'service_fee_rate': str(rate), 'principal_units': str(principal),
            'total_units': str(principal + fee), 'review_contract': target.address}


def verify_service_charge(row, target, receipt):
    from web3.logs import DISCARD
    if 'service_fee_units' not in row.summary:
        return
    info = row.summary
    entries = [e['args'] for e in target.events.FeePaid().process_receipt(receipt, errors=DISCARD)
               if e['address'].lower() == info['review_contract'].lower()]
    if int(info['service_fee_units']) == 0 and not entries:
        return
    if (len(entries) != 1 or entries[0]['payer'].lower() != row.address.lower()
            or entries[0]['treasury'].lower() != info['service_fee_recipient'].lower()
            or entries[0]['asset'].lower() != info['service_fee_asset'].lower()
            or int(entries[0]['amount']) != int(info['service_fee_units'])):
        raise HTTPException(422, 'Ziipa fee does not match the approved payment.')


def content_uri(uri):
    # Accept CIDs, never fetch a caller-controlled URL. No SSRF or credentials in metadata.
    if not re.fullmatch(r'ipfs://(?:b[a-z2-7]{20,120}|Qm[1-9A-HJ-NP-Za-km-z]{44})(?:/[A-Za-z0-9_.-]{1,80})?', uri):
        raise HTTPException(422, 'Use an ipfs:// content address or upload your own media.')
    try:
        CID.decode(uri[7:].split('/')[0])
    except (ValueError, KeyError):
        raise HTTPException(422, 'The IPFS content identifier is invalid.')
    return uri


def pin(data: bytes, filename: str):
    if config.pinata_jwt:
        try:
            response = httpx.post(
                'https://api.pinata.cloud/pinning/pinFileToIPFS',
                headers={'Authorization': f'Bearer {config.pinata_jwt}'},
                data={'pinataMetadata': json.dumps({'name': filename}),
                      'pinataOptions': json.dumps({'cidVersion': 1})},
                files={'file': (filename, data, 'application/octet-stream')},
                timeout=120, follow_redirects=False,
            )
            response.raise_for_status()
            return content_uri('ipfs://' + response.json()['IpfsHash'])
        except HTTPException:
            raise
        except Exception as exc:
            raise HTTPException(503, 'Pinata IPFS storage is unavailable. Nothing has been minted; retry when storage is ready.') from exc
    endpoint = config.ipfs_api_url.rstrip('/')
    if '://' not in endpoint:
        endpoint = 'http://' + endpoint
    try:
        response = httpx.post(endpoint + '/api/v0/add',
                              params={'pin':'true', 'cid-version':'1', 'raw-leaves':'true', 'wrap-with-directory':'false'},
                              files={'file':(filename, data, 'application/octet-stream')}, timeout=90, follow_redirects=False)
        response.raise_for_status()
        cid = response.json()['Hash']
        return content_uri('ipfs://' + cid)
    except HTTPException:
        raise
    except Exception:
        raise HTTPException(503, 'IPFS storage is unavailable. Nothing has been minted; retry storage when the service is ready.')


def canonical(document):
    raw = json.dumps(document, sort_keys=True, separators=(',', ':'), ensure_ascii=False).encode()
    return raw, hashlib.sha256(raw).hexdigest()
