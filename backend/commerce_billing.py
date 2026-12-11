"""Server-authoritative subscription snapshots shared by web, Android and iOS.

Disabled until products, prices, provider agreements and budget caps are reviewed.
Client receipts and webhook entitlement claims are NEVER accepted as grants.
"""
from dataclasses import dataclass
from datetime import datetime, timedelta, timezone
import hmac
import json
from pathlib import Path
from typing import Annotated, Literal
from urllib.parse import quote
import uuid

from fastapi import APIRouter, Depends, HTTPException, Request, Response
import httpx
from pydantic import BaseModel, Field
from pydantic_settings import BaseSettings, SettingsConfigDict
from sqlalchemy import DateTime, ForeignKey, JSON, String, delete, select
from sqlalchemy.orm import Mapped, Session, mapped_column
from starlette.concurrency import run_in_threadpool

from app import Base, User, current_user, db, guard, settings as app_settings

CATALOG = json.loads((Path(__file__).parent / 'commerce-catalog.json').read_text(encoding='utf8'))
PLANS = {plan['id']: plan for plan in CATALOG['plans']}
STORAGE_PLANS = frozenset({'storage_2', 'storage_10', 'storage_50'})
TEST_STORAGE_PLAN = 'storage_2'
TEST_STORE_PRODUCT = 'ziipa_storage_2_monthly'
TEST_STORE = 'test_store'
STOREKIT_SANDBOX = 'storekit_sandbox'
STOREKIT_SANDBOX_PRODUCT = 'ziipa_storage_2_sandbox_monthly'
STORE_REVIEW = 'store_review'
CUSTOMER_ID_PREFIX = 'ziipa_'
STOREKIT_CUSTOMER_ID_PREFIX = 'ziipa-storekit:'
TEST_ENVIRONMENTS = frozenset({'development', 'test', 'staging'})
Platform = Literal['ios', 'android', 'web']
PLATFORMS = ('ios', 'android', 'web')
STORE_PLATFORM = {
    'app_store': 'ios', 'play_store': 'android', 'rc_billing': 'web',
    'stripe': 'web', 'paddle': 'web',
}
SNAPSHOT_MAX_AGE = timedelta(minutes=15)
router = APIRouter(prefix='/api/services', dependencies=[Depends(current_user)])
webhooks = APIRouter(prefix='/api/services/webhooks')


class BillingSettings(BaseSettings):
    enabled: bool = False
    storage_upgrades_enabled: bool = False
    public_checkout_enabled: bool = False
    allow_sandbox: bool = False
    revenuecat_secret: str = Field(default='', repr=False)
    webhook_authorization: str = Field(default='', repr=False)
    ios_public_key: str = ''
    android_public_key: str = ''
    web_public_key: str = ''
    # Explicit allowlist: product identifier -> one reviewed package ID.
    product_plans: dict[str, str] = Field(default_factory=dict)
    # Legacy mapped products may still be verified. Checkout needs a reviewed platform.
    product_platforms: dict[str, Platform] = Field(default_factory=dict)
    store_review_enabled: bool = False
    store_review_user_ids: set[Annotated[int, Field(gt=0, strict=True)]] = Field(default_factory=set)
    store_review_products: dict[Literal['ios', 'android'], str] = Field(default_factory=dict)
    test_store_enabled: bool = False
    test_store_public_key: str = ''
    test_store_product_id: str = ''
    test_store_user_ids: set[int] = Field(default_factory=set)
    storekit_sandbox_enabled: bool = False
    storekit_sandbox_public_key: str = ''
    storekit_sandbox_product_id: str = ''
    storekit_sandbox_user_ids: set[int] = Field(default_factory=set)
    model_config = SettingsConfigDict(env_prefix='BILLING_', env_file='.env', extra='ignore')


config = BillingSettings()


class PurchaseRequest(BaseModel):
    platform: Platform
    purpose: Literal['purchase', 'restore'] = 'purchase'
    allow_test_store: bool = Field(default=False, strict=True)
    allow_storekit_sandbox: bool = Field(default=False, strict=True)


class BillingAccount(Base):
    __tablename__ = 'billing_accounts'
    owner_id: Mapped[int] = mapped_column(ForeignKey('users.id'), primary_key=True)
    external_id: Mapped[str] = mapped_column(String(48), unique=True, default=lambda: CUSTOMER_ID_PREFIX + uuid.uuid4().hex)
    snapshot: Mapped[dict] = mapped_column(JSON, default=dict)
    verified_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), nullable=True)


def utc(value):
    if not isinstance(value, str): return None
    try:
        result = datetime.fromisoformat(value.replace('Z', '+00:00'))
        return result.astimezone(timezone.utc) if result.tzinfo else None
    except (ValueError, OverflowError):
        return None


def clock():
    return datetime.now(timezone.utc)


def store_enabled():
    return bool(config.enabled and config.revenuecat_secret and config.product_plans)


def store_public_key(platform: Platform):
    key = {'ios': config.ios_public_key, 'android': config.android_public_key,
           'web': config.web_public_key}[platform]
    prefix = {'ios': 'appl_', 'android': 'goog_', 'web': 'rcb_'}[platform]
    if (not key.startswith(prefix) or len(key) <= len(prefix) or key != key.strip()
            or key == config.revenuecat_secret or (platform == 'web' and key.startswith('rcb_sb_'))):
        return ''
    return key


def webhook_configured():
    return len(config.webhook_authorization.strip()) >= 32


def plan_fits_capacity(plan):
    from media_quota import config as quota
    return quota.owner_max_bytes < PLANS[plan]['storage_gib'] * 1024 ** 3 <= quota.project_max_bytes


def test_mode():
    return config.test_store_enabled and app_settings.environment.strip().lower() in TEST_ENVIRONMENTS


def storekit_sandbox_mode():
    return config.storekit_sandbox_enabled and app_settings.environment.strip().lower() == 'staging'


def billing_identity_matches_mode(external_id):
    return external_id.startswith(STOREKIT_CUSTOMER_ID_PREFIX) == storekit_sandbox_mode()


def sandbox_configured(key, prefix, product, tester_ids):
    secret = config.revenuecat_secret
    return (config.enabled and config.allow_sandbox and config.storage_upgrades_enabled
            and key.startswith(prefix) and len(key) > len(prefix) and key == key.strip()
            and secret.startswith('sk_') and len(secret) > len('sk_')
            and webhook_configured() and bool(tester_ids)
            and bool(product) and product == product.strip() and product not in config.product_plans
            and plan_fits_capacity(TEST_STORAGE_PLAN))


def test_store_ready():
    product = config.test_store_product_id
    return (test_mode() and not storekit_sandbox_mode()
            and sandbox_configured(config.test_store_public_key, 'test_', product, config.test_store_user_ids))


def storekit_sandbox_ready():
    product = config.storekit_sandbox_product_id
    return (storekit_sandbox_mode() and not test_mode() and product == STOREKIT_SANDBOX_PRODUCT
            and sandbox_configured(config.storekit_sandbox_public_key, 'appl_', product,
                                   config.storekit_sandbox_user_ids))


def test_store_eligible(owner_id):
    return owner_id in config.test_store_user_ids and test_store_ready()


def storekit_sandbox_eligible(owner_id):
    return owner_id in config.storekit_sandbox_user_ids and storekit_sandbox_ready()


def can_verify(owner_id):
    if storekit_sandbox_mode():
        return storekit_sandbox_eligible(owner_id)
    return store_enabled() or test_store_eligible(owner_id)


def live_storage_product(product, plan):
    # The first live 2 GiB offer must use a separately reviewed SKU/platform.
    # Never repurpose either sandbox SKU after its environment flags are cleared.
    return plan != TEST_STORAGE_PLAN or (
        product not in (TEST_STORE_PRODUCT, config.test_store_product_id,
                        STOREKIT_SANDBOX_PRODUCT, config.storekit_sandbox_product_id)
        and config.product_platforms.get(product) in PLATFORMS
    )


def checkout_products(platform: Platform, owner_id: int | None):
    key = store_public_key(platform)
    if (test_mode() or storekit_sandbox_mode()
            or not (store_enabled() and key and config.storage_upgrades_enabled and webhook_configured())):
        return {}
    products = {
        product: plan
        for product, plan in config.product_plans.items()
        if (product and product not in (config.test_store_product_id, STOREKIT_SANDBOX_PRODUCT)
            and plan in STORAGE_PLANS and config.product_platforms.get(product) == platform
            and live_storage_product(product, plan)
            and plan_fits_capacity(plan))
    }
    if not config.store_review_enabled:
        return products if config.public_checkout_enabled else {}
    # An incomplete review configuration must never fall through to public checkout.
    secret = config.revenuecat_secret
    product = config.store_review_products.get(platform)
    if (app_settings.environment.strip().lower() != 'production'
            or type(owner_id) is not int or owner_id not in config.store_review_user_ids
            or platform not in ('ios', 'android')
            or config.allow_sandbox or config.test_store_enabled or config.storekit_sandbox_enabled
            or not (len(key) > 5 and key == key.strip()
                    and secret.startswith('sk_') and len(secret) > 3 and secret == secret.strip())
            or not product or product != product.strip() or products.get(product) != TEST_STORAGE_PLAN):
        return {}
    return {product: TEST_STORAGE_PLAN}


def account(session, owner_id):
    from marketplace import lock_owner
    lock_owner(session, owner_id)
    row = session.get(BillingAccount, owner_id)
    if not row:
        if not session.get(User, owner_id, populate_existing=True):
            raise HTTPException(404, 'Your account is no longer available.')
        row = BillingAccount(owner_id=owner_id)
        if storekit_sandbox_mode():
            row.external_id = STOREKIT_CUSTOMER_ID_PREFIX + uuid.uuid4().hex
        session.add(row); session.flush()
    if not billing_identity_matches_mode(row.external_id):
        raise HTTPException(409, 'This account is linked to a different checkout environment.')
    return row


def store_matches(product, store):
    if not isinstance(store, str) or store not in STORE_PLATFORM:
        return False
    platform = config.product_platforms.get(product)
    return platform is None or platform == STORE_PLATFORM[store]


def grant_plan(product, store, sandbox, owner_id):
    if type(sandbox) is not bool:
        return None
    if storekit_sandbox_mode():
        if (sandbox and store == 'app_store' and product == STOREKIT_SANDBOX_PRODUCT
                and storekit_sandbox_eligible(owner_id)):
            return TEST_STORAGE_PLAN
        return None
    if store == TEST_STORE:
        if (sandbox and product == config.test_store_product_id and test_store_eligible(owner_id)):
            return TEST_STORAGE_PLAN
        return None
    if product in (config.test_store_product_id, STOREKIT_SANDBOX_PRODUCT) or not store_matches(product, store):
        return None
    plan = config.product_plans.get(product)
    if plan == TEST_STORAGE_PLAN:
        platform = STORE_PLATFORM.get(store)
        if (test_mode() or not live_storage_product(product, plan)
                or config.product_platforms.get(product) != platform):
            return None
        if not sandbox or (config.store_review_enabled and platform in ('ios', 'android')
                           and checkout_products(platform, owner_id).get(product) == plan):
            return plan
        return None
    if (plan in PLANS and plan != 'free'
            and (not sandbox or (config.allow_sandbox and not config.store_review_enabled))):
        return plan
    return None


def identified_subscription(entitlement, subscriptions):
    identifier = entitlement.get('product_identifier')
    if not isinstance(identifier, str) or not identifier:
        return None
    base, separator, suffix = identifier.partition(':')
    exact = subscriptions.get(identifier)
    subscription = exact if isinstance(exact, dict) else subscriptions.get(base)
    if not isinstance(subscription, dict) or not base or (separator and not suffix):
        return None
    source_plan = subscription.get('product_plan_identifier')
    entitlement_plan = entitlement.get('product_plan_identifier')
    if any(value is not None and (not isinstance(value, str) or not value or ':' in value)
           for value in (source_plan, entitlement_plan, suffix if separator else None)):
        return None
    # Get Customer uses bare subscription keys with the base plan recorded
    # separately. Older plans without a suffix keep their exact identifiers.
    attested_plan = source_plan or (suffix if isinstance(exact, dict) else None)
    if (separator and suffix != attested_plan) or (entitlement_plan and entitlement_plan != attested_plan):
        return None
    return (f'{base}:{attested_plan}' if attested_plan else identifier), subscription


def verified_snapshot(value, now=None, *, external_id=None, owner_id=None):
    """Verify active mapped subscriptions and scope sandbox storage to allowed testers."""
    current = now or clock()
    if not isinstance(value, dict) or not isinstance(value.get('subscriber'), dict):
        raise ValueError('Invalid provider snapshot')
    subscriber = value['subscriber']
    original = subscriber.get('original_app_user_id')
    if external_id and not billing_identity_matches_mode(external_id):
        return {'grants': []}
    if (external_id and isinstance(original, str)
            and original.startswith((CUSTOMER_ID_PREFIX, STOREKIT_CUSTOMER_ID_PREFIX)) and original != external_id):
        # Do not grant to a different Ziipa account if a provider profile was aliased.
        return {'grants': []}
    entitlements = subscriber.get('entitlements', {})
    subscriptions = subscriber.get('subscriptions', {})
    if not isinstance(entitlements, dict) or not isinstance(subscriptions, dict):
        raise ValueError('Invalid provider snapshot')
    grants = []
    for entitlement in entitlements.values():
        if not isinstance(entitlement, dict): continue
        source = identified_subscription(entitlement, subscriptions)
        if source is None: continue
        product, subscription = source
        store = subscription.get('store')
        sandbox = subscription.get('is_sandbox')
        plan = grant_plan(product, store, sandbox, owner_id)
        if not plan or (plan == TEST_STORAGE_PLAN and sandbox and (not external_id or original != external_id)):
            continue
        expires = utc(entitlement.get('expires_date'))
        source_expires = utc(subscription.get('expires_date'))
        purchased = utc(subscription.get('purchase_date'))
        if (not expires or not source_expires or not purchased or purchased > current + timedelta(minutes=5)
                or min(expires, source_expires) <= current or subscription.get('refunded_at')):
            continue
        grants.append({'plan': plan, 'product': product, 'expires_at': min(expires, source_expires).isoformat(),
                       'store': store, 'sandbox': sandbox})
    return {'grants': grants}


def fetch_snapshot(external_id, *, owner_id):
    if not billing_identity_matches_mode(external_id):
        return {'grants': []}
    # Fixed origin, random own-account ID, no user URL or redirects.
    try:
        with httpx.Client(timeout=10, follow_redirects=False, trust_env=False) as client:
            with client.stream('GET', 'https://api.revenuecat.com/v1/subscribers/' + quote(external_id, safe=''),
                               headers={'Authorization': 'Bearer ' + config.revenuecat_secret}) as response:
                response.raise_for_status()
                pieces, size = [], 0
                for part in response.iter_bytes():
                    size += len(part)
                    if size > 256000: raise ValueError('Oversized snapshot')
                    pieces.append(part)
        return verified_snapshot(json.loads(b''.join(pieces)), external_id=external_id, owner_id=owner_id)
    except (httpx.HTTPError, ValueError, TypeError):
        raise HTTPException(503, 'Purchases cannot be verified right now. No new access was granted; please retry.') from None


def verification_time(row):
    stamp = row.verified_at
    return stamp.replace(tzinfo=timezone.utc) if stamp and stamp.tzinfo is None else stamp


def eligible_grants(row):
    return [grant for grant in row.snapshot.get('grants', [])
            if grant.get('plan') in PLANS
            and grant_plan(grant.get('product'), grant.get('store'), grant.get('sandbox'), row.owner_id) == grant['plan']]


def active_grants(row):
    if not row or not row.verified_at or not can_verify(row.owner_id) or not billing_identity_matches_mode(row.external_id):
        return []
    current = clock()
    # A short freshness window also bounds refund/transfer propagation if webhooks fail.
    if verification_time(row) < current - SNAPSHOT_MAX_AGE: return []
    return [grant for grant in eligible_grants(row)
            if (expires := utc(grant.get('expires_at'))) and expires > current]


@dataclass(frozen=True)
class StorageRefresh:
    external_id: str
    previous_verification: datetime
    snapshot: dict


def prepare_storage_refresh(session, owner_id):
    """Fetch a stale paid snapshot before taking the project or owner lock."""
    if not (can_verify(owner_id) and config.storage_upgrades_enabled):
        return None
    row = session.get(BillingAccount, owner_id)
    if not row or not row.verified_at or not billing_identity_matches_mode(row.external_id):
        return None
    current = clock()
    stamp = verification_time(row)
    expires = [value for grant in eligible_grants(row)
               if (value := utc(grant.get('expires_at')))]
    if not expires or (stamp >= current - SNAPSHOT_MAX_AGE and min(expires) > current):
        return None
    try:
        return StorageRefresh(row.external_id, stamp, fetch_snapshot(row.external_id, owner_id=owner_id))
    except HTTPException as exc:
        if exc.status_code != 503:
            raise
        return None


def apply_storage_refresh(session, owner_id, prepared):
    """Apply only if a webhook or another request has not verified a newer state."""
    if prepared is None:
        return
    row = session.get(BillingAccount, owner_id, populate_existing=True)
    if (row and row.external_id == prepared.external_id and billing_identity_matches_mode(row.external_id)
            and verification_time(row) == prepared.previous_verification):
        row.snapshot = prepared.snapshot
        row.verified_at = clock()


def storage_limit(session, owner_id, free_limit):
    if not config.storage_upgrades_enabled: return free_limit
    grants = active_grants(session.get(BillingAccount, owner_id, populate_existing=True))
    return max([free_limit, *(PLANS[grant['plan']]['storage_gib'] * 1024 ** 3 for grant in grants)])


def status(session, user):
    from media_quota import usage, config as quota
    row = session.get(BillingAccount, user.id)
    grants = active_grants(row)
    linked = row is None or billing_identity_matches_mode(row.external_id)
    storekit = linked and storekit_sandbox_eligible(user.id)
    test_store = linked and test_store_eligible(user.id)
    purchase_plan_ids = {platform: [] for platform in PLATFORMS}
    if not linked:
        checkout, restore, checkout_environment = [], [], None
    elif storekit or test_store:
        checkout = restore = ['ios'] if storekit else list(PLATFORMS)
        for platform in checkout:
            purchase_plan_ids[platform] = [TEST_STORAGE_PLAN]
        checkout_environment = STOREKIT_SANDBOX if storekit else TEST_STORE
    else:
        purchase_plan_ids = {
            platform: sorted(set(checkout_products(platform, user.id).values())) for platform in PLATFORMS
        }
        checkout = [platform for platform in PLATFORMS if purchase_plan_ids[platform]]
        restore = [platform for platform in PLATFORMS if not (test_mode() or storekit_sandbox_mode())
                   and store_enabled() and store_public_key(platform)]
        checkout_environment = (STORE_REVIEW if config.store_review_enabled else 'store') if checkout else None
    sandbox = storekit or test_store
    catalog_plans = [
        {**plan, 'monthly_price_cents': 0} if sandbox and plan['id'] == TEST_STORAGE_PLAN else plan
        for plan in CATALOG['plans']
        if sandbox or plan['id'] != TEST_STORAGE_PLAN
        or any(TEST_STORAGE_PLAN in plans for plans in purchase_plan_ids.values())
        or any(grant['plan'] == TEST_STORAGE_PLAN for grant in grants)
    ]
    catalog_data = {**CATALOG, 'plans': catalog_plans}
    return {'catalog': catalog_data, 'billing_enabled': linked and can_verify(user.id), 'grants': grants,
            'storage': {'used_bytes': usage(session, user.id), 'limit_bytes': storage_limit(session, user.id, quota.owner_max_bytes)},
            'purchase_requirements': ('Test checkout. No charge.' if storekit or test_store else
                                      'Review the price and renewal terms at checkout.' if checkout else
                                      'Storage purchases are currently unavailable.'),
            'provider': 'revenuecat', 'available_platforms': checkout,
            'purchase_plan_ids': purchase_plan_ids,
            'restore_platforms': restore,
            'checkout_environment': checkout_environment}


@router.get('/catalog')
def catalog(response: Response, user: User = Depends(current_user), session: Session = Depends(db)):
    response.headers['Cache-Control'] = 'private, no-store'
    row = session.get(BillingAccount, user.id)
    if can_verify(user.id) and row and billing_identity_matches_mode(row.external_id):
        stamp = verification_time(row)
        if not stamp or stamp < clock() - timedelta(minutes=5):
            row = account(session, user.id)
            row.snapshot = fetch_snapshot(row.external_id, owner_id=row.owner_id); row.verified_at = clock(); session.commit()
    return status(session, user)


@router.post('/purchase-context', dependencies=[Depends(guard)])
def purchase_context(data: PurchaseRequest, response: Response, user: User = Depends(current_user), session: Session = Depends(db)):
    response.headers['Cache-Control'] = 'private, no-store'
    purchase = data.purpose == 'purchase'
    if (data.allow_test_store and data.allow_storekit_sandbox
            or data.allow_test_store != test_mode()
            or data.allow_storekit_sandbox != storekit_sandbox_mode()):
        raise HTTPException(503, 'Purchases are unavailable on this platform.')
    if storekit_sandbox_mode():
        checkout_environment = STOREKIT_SANDBOX
        key = config.storekit_sandbox_public_key if data.platform == 'ios' and storekit_sandbox_eligible(user.id) else ''
        products = {STOREKIT_SANDBOX_PRODUCT: TEST_STORAGE_PLAN} if key and purchase else {}
    elif test_mode():
        checkout_environment = TEST_STORE
        key = config.test_store_public_key if test_store_eligible(user.id) else ''
        products = {config.test_store_product_id: TEST_STORAGE_PLAN} if key and purchase else {}
    else:
        checkout_environment = STORE_REVIEW if purchase and config.store_review_enabled else 'store'
        key = store_public_key(data.platform) if store_enabled() else ''
        products = checkout_products(data.platform, user.id) if purchase else {}
    if not key or (purchase and not products):
        raise HTTPException(503, 'Purchases are unavailable on this platform.')
    row = account(session, user.id); session.commit()
    return {'app_user_id': row.external_id, 'public_key': key,
            'product_plans': products, 'storage_upgrades_enabled': config.storage_upgrades_enabled,
            'checkout_environment': checkout_environment}


@router.post('/refresh', dependencies=[Depends(guard)])
def refresh(user: User = Depends(current_user), session: Session = Depends(db)):
    if not can_verify(user.id): raise HTTPException(503, 'Purchase verification is not configured.')
    row = account(session, user.id)
    row.snapshot = fetch_snapshot(row.external_id, owner_id=row.owner_id); row.verified_at = clock()
    session.commit()
    return status(session, user)


@webhooks.post('/revenuecat')
async def webhook(request: Request, session: Session = Depends(db)):
    secret = config.webhook_authorization
    verify = storekit_sandbox_ready() if storekit_sandbox_mode() else store_enabled() or test_store_ready()
    if not verify or not webhook_configured():
        raise HTTPException(503, 'Billing is not activated.')
    if not hmac.compare_digest(request.headers.get('authorization', '').encode('utf8'), secret.encode('utf8')):
        raise HTTPException(401, 'Not authorized.')
    body = b''
    async for part in request.stream():
        body += part
        if len(body) > 65536: raise HTTPException(413, 'Event too large.')
    try:
        event = json.loads(body)['event']
        aliases = event.get('aliases', [])
        if not isinstance(aliases, list):
            raise ValueError()
        candidates = [event.get('app_user_id'), event.get('original_app_user_id'), *aliases]
        if event.get('type') == 'TRANSFER':
            for field in ('transferred_from', 'transferred_to'):
                transferred = event.get(field, [])
                if not isinstance(transferred, list):
                    raise ValueError()
                candidates.extend(transferred)
        prefix = STOREKIT_CUSTOMER_ID_PREFIX if storekit_sandbox_mode() else CUSTOMER_ID_PREFIX
        ids = {value for value in candidates
               if isinstance(value, str) and value.startswith(prefix) and len(value) <= 48}
        if len(ids) > 20: raise ValueError()
    except (ValueError, TypeError, KeyError, AttributeError):
        raise HTTPException(400, 'Invalid event.') from None
    # Ignore all embedded grant/payment claims. Re-fetch current provider truth;
    # duplicated and out-of-order events cannot replay old access.
    def reconcile():
        from marketplace import lock_owner
        owners = list(session.scalars(select(BillingAccount.owner_id).where(
            BillingAccount.external_id.in_(ids)).order_by(BillingAccount.owner_id)))
        for owner_id in owners:
            if not can_verify(owner_id):
                continue
            lock_owner(session, owner_id)
            row = session.get(BillingAccount, owner_id, populate_existing=True)
            if not row or row.external_id not in ids:
                continue
            row.snapshot = fetch_snapshot(row.external_id, owner_id=row.owner_id); row.verified_at = clock()
        session.commit()

    await run_in_threadpool(reconcile)
    return {'ok': True}


def export_billing(session, owner_id):
    row = session.get(BillingAccount, owner_id)
    return {'grants': active_grants(row), 'verified_at': row.verified_at.isoformat() if row and row.verified_at else None}


def delete_billing(session, owner_id):
    # Provider financial records have independent retention. Removing this random
    # mapping immediately prevents future webhooks attaching to a deleted user.
    session.execute(delete(BillingAccount).where(BillingAccount.owner_id == owner_id))
