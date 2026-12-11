"""Store privacy, persisted revisions, factual AI review and purchase authority."""
import base64
from datetime import datetime, timedelta, timezone
from types import SimpleNamespace
import uuid

from fastapi import Depends, FastAPI, HTTPException
from fastapi.testclient import TestClient
import httpx
import pytest
from sqlalchemy import create_engine, select
from sqlalchemy.orm import sessionmaker

import app as core
import creator
from account_services import AccountState
from admin_services import AdminUserState
import commerce_billing as billing
import marketplace as market
import media_quota
from media_quota import available_bytes
from storage_services import LocalStorage

PNG = base64.b64decode('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jE9sAAAAASUVORK5CYII=')


@pytest.fixture
def ctx(tmp_path, monkeypatch):
    engine = create_engine('sqlite:///' + str(tmp_path / 'store.sqlite'), connect_args={'check_same_thread': False})
    core.Base.metadata.create_all(engine)
    factory = sessionmaker(engine, expire_on_commit=False)
    with factory() as session:
        users = [core.User(name=name, email=name + '@example.test', password_hash='unused') for name in ('seller', 'buyer', 'moderator')]
        session.add_all(users); session.commit()
        session.add(AdminUserState(user_id=users[2].id, role='moderator')); session.commit()
    actor = {'id': users[0].id}
    api = FastAPI(); api.include_router(market.router); api.include_router(billing.router); api.include_router(billing.webhooks)
    def db():
        with factory() as session: yield session
    def user(session=Depends(core.db)):
        if not actor['id']: raise HTTPException(401, 'Sign in')
        return session.get(core.User, actor['id'])
    api.dependency_overrides.update({core.db: db, core.current_user: user, core.guard: lambda: None})
    provider = LocalStorage(); provider.root = tmp_path / 'photos'; provider.root.mkdir()
    monkeypatch.setattr(creator, 'storage', lambda: provider)
    monkeypatch.setattr(billing.config, 'enabled', False)
    monkeypatch.setattr(billing.config, 'storage_upgrades_enabled', False)
    monkeypatch.setattr(billing.config, 'public_checkout_enabled', False)
    monkeypatch.setattr(billing.config, 'allow_sandbox', False)
    monkeypatch.setattr(billing.config, 'revenuecat_secret', '')
    monkeypatch.setattr(billing.config, 'webhook_authorization', '')
    monkeypatch.setattr(billing.config, 'ios_public_key', '')
    monkeypatch.setattr(billing.config, 'android_public_key', '')
    monkeypatch.setattr(billing.config, 'web_public_key', '')
    monkeypatch.setattr(billing.config, 'product_plans', {'ziipa_creator_monthly': 'creator'})
    monkeypatch.setattr(billing.config, 'product_platforms', {})
    monkeypatch.setattr(billing.config, 'store_review_enabled', False)
    monkeypatch.setattr(billing.config, 'store_review_user_ids', set())
    monkeypatch.setattr(billing.config, 'store_review_products', {})
    monkeypatch.setattr(billing.config, 'test_store_enabled', False)
    monkeypatch.setattr(billing.config, 'test_store_public_key', '')
    monkeypatch.setattr(billing.config, 'test_store_product_id', '')
    monkeypatch.setattr(billing.config, 'test_store_user_ids', set())
    monkeypatch.setattr(billing.config, 'storekit_sandbox_enabled', False)
    monkeypatch.setattr(billing.config, 'storekit_sandbox_public_key', '')
    monkeypatch.setattr(billing.config, 'storekit_sandbox_product_id', '')
    monkeypatch.setattr(billing.config, 'storekit_sandbox_user_ids', set())
    import music_api
    monkeypatch.setattr(music_api, 'provider_status', lambda: {'available': False, 'model': None})
    with TestClient(api) as client:
        yield SimpleNamespace(client=client, factory=factory, users=users, actor=actor, provider=provider, monkeypatch=monkeypatch)
    engine.dispose()


def image(ctx, owner_id=None, content=PNG, mime='image/png'):
    with ctx.factory() as session:
        row = creator.CreatorMedia(id=str(uuid.uuid4()), owner_id=owner_id or ctx.users[0].id, content_type=mime, size=len(content))
        session.add(row); session.commit()
        ctx.provider.path(row.id).write_bytes(content)
        return row.id


def storefront(ctx):
    return ctx.client.post('/api/store/storefront', json={'name': 'Originals studio', 'description': 'Independent work', 'enabled': True, 'revision': 0})


def listing(ctx, **changes):
    value = {'title': 'Original ambient EP', 'description': 'Five original tracks.', 'kind': 'digital', 'category': 'music',
             'price_cents': 1200, 'photo_ids': [], 'delivery': 'WAV download; personal listening license.', 'status': 'draft'}
    value.update(changes)
    return ctx.client.post('/api/store/listings', json=value)


def published(ctx, **changes):
    assert storefront(ctx).status_code == 200
    return listing(ctx, photo_ids=[image(ctx)], status='published', rights_confirmed=True, adult_seller=True, **changes)


def test_storefront_and_draft_survive_new_request_sessions_and_reject_stale_edits(ctx):
    first = storefront(ctx)
    assert first.status_code == 200 and first.json()['revision'] == 1
    assert storefront(ctx).status_code == 409
    draft = listing(ctx, id=str(uuid.uuid4())).json()
    loaded = ctx.client.get('/api/store/mine').json()
    assert loaded['storefront'] == first.json()
    assert loaded['listings'][0]['id'] == draft['id']
    saved = listing(ctx, id=draft['id'], revision=1, title='Revised EP')
    assert saved.status_code == 200 and saved.json()['revision'] == 2
    assert listing(ctx, id=draft['id'], revision=1, title='Stale overwrite').status_code == 409
    assert ctx.client.get('/api/store/mine').json()['listings'][0]['title'] == 'Revised EP'


def test_private_drafts_and_foreign_product_photos_never_leak(ctx):
    draft = listing(ctx, photo_ids=[image(ctx)]).json()
    photo = draft['photos'][0]
    ctx.actor['id'] = ctx.users[1].id
    assert ctx.client.get('/api/store/mine').json()['listings'] == []
    assert ctx.client.get('/api/store/listings').json()['items'] == []
    assert ctx.client.get(photo).status_code == 404
    assert listing(ctx, id=draft['id'], revision=1).status_code == 404
    assert listing(ctx, photo_ids=[draft['photo_ids'][0]]).status_code == 422


@pytest.mark.parametrize('change', [{'rights_confirmed': False}, {'adult_seller': False}, {'photo_ids': []},
                                   {'price_cents': 0}, {'description': ''}, {'delivery': ''},
                                   {'kind': 'merchandise', 'condition': 'not_applicable'}])
def test_publishing_requires_reviewed_facts_photos_price_and_rights(ctx, change):
    storefront(ctx)
    values = dict(photo_ids=[image(ctx)], status='published', rights_confirmed=True, adult_seller=True)
    values.update(change)
    assert listing(ctx, **values).status_code == 422
    assert ctx.client.get('/api/store/listings').json()['items'] == []


def test_malformed_image_cannot_be_published_even_with_image_mime(ctx):
    storefront(ctx)
    response = listing(ctx, photo_ids=[image(ctx, content=b'not a real image')], status='published', rights_confirmed=True, adult_seller=True)
    assert response.status_code == 415


def test_published_photos_and_products_follow_store_privacy_and_seller_status(ctx):
    response = published(ctx)
    assert response.status_code == 200
    row = response.json()
    ctx.actor['id'] = ctx.users[1].id
    public = ctx.client.get('/api/store/listings').json()['items'][0]
    assert 'photo_ids' not in public and 'rights_confirmed' not in public
    assert public['checkout_ready'] is False
    photo = ctx.client.get(public['photos'][0])
    assert photo.status_code == 200 and photo.content == PNG and 'no-store' in photo.headers['cache-control']
    with ctx.factory() as session:
        session.add(AccountState(owner_id=ctx.users[0].id, privacy={'profile_visibility': 'private'})); session.commit()
    assert ctx.client.get('/api/store/listings').json()['items'] == []
    assert ctx.client.get(public['photos'][0]).status_code == 404
    ctx.actor['id'] = ctx.users[0].id
    assert ctx.client.get('/api/store/mine').json()['listings'][0]['id'] == row['id']


def test_search_filter_price_sort_and_pagination_across_members(ctx):
    published(ctx)
    listing(ctx, title='Original T shirt', kind='merchandise', category='merch', condition='new', price_cents=2500,
            photo_ids=[image(ctx)], status='published', rights_confirmed=True, adult_seller=True)
    assert len(ctx.client.get('/api/store/listings?kind=digital').json()['items']) == 1
    assert ctx.client.get('/api/store/listings?q=SHIRT').json()['items'][0]['category'] == 'merch'
    assert ctx.client.get('/api/store/listings?min_price=2000').json()['items'][0]['price_cents'] == 2500
    assert ctx.client.get('/api/store/listings?sort=price_high').json()['items'][0]['price_cents'] == 2500
    assert ctx.client.get('/api/store/listings?q=%25').json()['items'] == []  # literal %, not a wildcard
    assert ctx.client.get('/api/store/listings?after=100001').status_code == 422


def test_disabled_store_sold_and_archived_products_leave_market_immediately(ctx):
    row = published(ctx).json()
    assert listing(ctx, id=row['id'], revision=1, status='sold').status_code == 200
    assert ctx.client.get('/api/store/listings').json()['items'] == []
    assert ctx.client.post('/api/store/storefront', json={'name': 'Originals studio', 'enabled': False, 'revision': 1}).status_code == 200
    assert ctx.client.get('/api/store/mine').json()['listings'][0]['status'] == 'sold'


def test_reporting_and_moderator_hiding_cannot_be_bypassed_by_seller(ctx):
    row = published(ctx).json()
    ctx.actor['id'] = ctx.users[1].id
    for _ in range(2):
        assert ctx.client.post(f"/api/store/listings/{row['id']}/report", json={'reason': 'Possible rights problem'}).status_code == 200
    assert ctx.client.get('/api/store/moderation').status_code == 403
    ctx.actor['id'] = ctx.users[2].id
    reports = ctx.client.get('/api/store/moderation').json()['reports']
    assert len(reports) == 1
    assert ctx.client.post(f"/api/store/listings/{row['id']}/moderate", json={'revision': 1, 'hidden': True, 'reason': 'Review rights'}).status_code == 200
    ctx.actor['id'] = ctx.users[0].id
    assert listing(ctx, id=row['id'], revision=2).status_code == 403
    assert ctx.client.get('/api/store/listings').json()['items'] == []


def test_ai_unavailable_leaves_manual_draft_unchanged_and_requires_consent(ctx):
    row = listing(ctx).json()
    assert ctx.client.post('/api/store/suggest', json={'prompt': 'Original ambient music', 'kind': 'digital', 'consent': False}).status_code == 422
    assert ctx.client.post('/api/store/suggest', json={'prompt': 'Original ambient music', 'kind': 'digital', 'consent': True}).status_code == 503
    assert ctx.client.get('/api/store/mine').json()['listings'][0]['id'] == row['id']
    assert market.Suggestion.model_validate({'title': 'Original EP', 'description': 'Five original tracks', 'storefront_name': 'Originals', 'descriptor': 'Ambient music'}).title == 'Original EP'
    with pytest.raises(ValueError):
        market.Suggestion.model_validate({'title': '<script>', 'description': 'x', 'storefront_name': 'AI', 'descriptor': ''})


def test_ai_suggestions_are_text_only_reviewed_and_never_save_or_publish(ctx, monkeypatch):
    from contextlib import nullcontext
    import music_api
    monkeypatch.setattr(music_api, 'provider_status', lambda: {'available': True, 'model': 'test-model'})
    monkeypatch.setattr(music_api, 'inference_budget', lambda _: nullcontext())
    monkeypatch.setattr(music_api.config, 'inference_provider', 'private')
    captured = []
    def infer(messages, schema, **_kwargs):
        captured.append(messages)
        return {'title': 'Original EP', 'description': 'Five original tracks.', 'storefront_name': 'Originals', 'descriptor': 'Ambient music'}
    monkeypatch.setattr(music_api.assistant, 'infer_json', infer)
    result = ctx.client.post('/api/store/suggest', json={'prompt': 'I made five original ambient tracks.', 'kind': 'digital', 'consent': True})
    assert result.status_code == 200 and result.json()['review_required'] is True
    assert result.json()['suggestion']['title'] == 'Original EP'
    assert 'photo_ids' not in str(captured) and ctx.users[0].email not in str(captured)
    assert ctx.client.get('/api/store/mine').json()['listings'] == []


def test_seller_store_header_respects_public_visibility_and_disable(ctx):
    published(ctx)
    seller_id = ctx.users[0].id
    ctx.actor['id'] = ctx.users[1].id
    header = ctx.client.get(f'/api/store/listings?seller_id={seller_id}').json()['storefront']
    assert header['name'] == 'Originals studio'
    with ctx.factory() as session:
        row = session.get(market.Storefront, seller_id); row.data = {**row.data, 'enabled': False}; session.commit()
    result = ctx.client.get(f'/api/store/listings?seller_id={seller_id}').json()
    assert result['storefront'] is None and result['items'] == []


def provider_value(product='ziipa_creator_monthly', now=None, **changes):
    now = now or datetime.now(timezone.utc)
    expiry = (now + timedelta(days=1)).isoformat()
    sub = {'purchase_date': now.isoformat(), 'expires_date': expiry,
           'is_sandbox': False, 'store': 'app_store', 'refunded_at': None, **changes}
    return {'subscriber': {'entitlements': {'creator': {'product_identifier': product, 'expires_date': expiry}},
                           'subscriptions': {product: sub}}}


@pytest.mark.parametrize('change', [{'is_sandbox': True}, {'is_sandbox': 'false'}, {'store': 'promotional'},
                                   {'refunded_at': '2026-01-01T00:00:00Z'}, {'expires_date': None},
                                   {'expires_date': '2000-01-01T00:00:00Z'}, {'purchase_date': '2099-01-01T00:00:00Z'}])
def test_server_does_not_grant_unverified_unsupported_or_expired_purchases(ctx, change):
    assert billing.verified_snapshot(provider_value(**change))['grants'] == []


def test_native_and_web_have_same_account_entitlements_and_project_cap_still_applies(ctx, monkeypatch):
    monkeypatch.setattr(billing.config, 'enabled', True)
    monkeypatch.setattr(billing.config, 'storage_upgrades_enabled', True)
    monkeypatch.setattr(billing.config, 'revenuecat_secret', 'server-only-test-key')
    monkeypatch.setattr(billing.config, 'ios_public_key', 'appl_public')
    monkeypatch.setattr(billing.config, 'web_public_key', 'rcb_public')
    monkeypatch.setattr(billing, 'fetch_snapshot', lambda _, **kwargs: billing.verified_snapshot(provider_value()))
    ios = ctx.client.post('/api/services/purchase-context', json={'platform': 'ios', 'purpose': 'restore'}).json()
    web = ctx.client.post('/api/services/purchase-context', json={'platform': 'web', 'purpose': 'restore'}).json()
    assert ios['app_user_id'] == web['app_user_id'] and ios['public_key'] != web['public_key']
    assert ios['product_plans'] == web['product_plans'] == {}
    assert 'revenuecat_secret' not in ios
    refreshed = ctx.client.post('/api/services/refresh', json={}).json()
    assert refreshed['storage']['limit_bytes'] == 10 * 1024 ** 3
    assert ctx.client.get('/api/services/catalog').json()['grants'] == refreshed['grants']
    monkeypatch.setattr(media_quota.config, 'project_max_bytes', 12345)
    with ctx.factory() as session: assert available_bytes(session, ctx.users[0].id) == 12345
    ctx.actor['id'] = ctx.users[1].id
    assert ctx.client.get('/api/services/catalog').json()['grants'] == []
    assert ctx.client.post('/api/services/purchase-context', json={
        'platform': 'web', 'purpose': 'restore'}).json()['app_user_id'] != ios['app_user_id']


def configure_storage_purchases(monkeypatch):
    for field, value in {
        'enabled': True,
        'storage_upgrades_enabled': True,
        'public_checkout_enabled': True,
        'revenuecat_secret': 'server-only-test-key',
        'webhook_authorization': 'Bearer ' + 'x' * 40,
        'ios_public_key': 'appl_fixture',
        'android_public_key': 'goog_fixture',
        'web_public_key': 'rcb_fixture',
        'product_plans': {
            'ios_storage_10': 'storage_10',
            'android_storage_10:monthly': 'storage_10',
            'web_storage_50': 'storage_50',
            'legacy_storage_10': 'storage_10',
            'ziipa_creator_monthly': 'creator',
        },
        'product_platforms': {
            'ios_storage_10': 'ios', 'android_storage_10:monthly': 'android',
            'web_storage_50': 'web', 'ziipa_creator_monthly': 'ios',
        },
    }.items():
        monkeypatch.setattr(billing.config, field, value)
    monkeypatch.setattr(billing, 'fetch_snapshot', lambda _, **kwargs: {'grants': []})
    monkeypatch.setattr(media_quota.config, 'owner_max_bytes', 1024 ** 3)
    monkeypatch.setattr(media_quota.config, 'project_max_bytes', 50 * 1024 ** 3)


def test_checkout_accepts_only_platform_storage_products_with_provisioned_capacity(ctx, monkeypatch):
    configure_storage_purchases(monkeypatch)
    picks = {
        'ios': {'ios_storage_10': 'storage_10'},
        'android': {'android_storage_10:monthly': 'storage_10'},
        'web': {'web_storage_50': 'storage_50'},
    }
    catalog = ctx.client.get('/api/services/catalog').json()
    assert catalog['available_platforms'] == catalog['restore_platforms'] == list(picks)
    contexts = [ctx.client.post('/api/services/purchase-context', json={'platform': platform}).json()
                for platform in picks]
    assert [context['product_plans'] for context in contexts] == list(picks.values())
    assert len({context['app_user_id'] for context in contexts}) == 1
    assert all(context['public_key'] != billing.config.revenuecat_secret for context in contexts)
    monkeypatch.setattr(media_quota.config, 'project_max_bytes', 6 * 1024 ** 3)
    result = ctx.client.get('/api/services/catalog').json()
    assert result['available_platforms'] == []
    assert result['restore_platforms'] == list(picks)
    assert ctx.client.post('/api/services/purchase-context', json={'platform': 'ios'}).status_code == 503
    assert ctx.client.post('/api/services/purchase-context', json={
        'platform': 'ios', 'purpose': 'restore'}).json()['product_plans'] == {}


def configure_live_storage_two(monkeypatch):
    configure_storage_purchases(monkeypatch)
    products = {
        'ios_storage_2_live': 'ios',
        'android_storage_2_live:monthly': 'android',
        'web_storage_2_live': 'web',
    }
    monkeypatch.setattr(billing.config, 'product_plans', {
        **billing.config.product_plans, **{product: 'storage_2' for product in products},
    })
    monkeypatch.setattr(billing.config, 'product_platforms', {
        **billing.config.product_platforms, **products,
    })
    monkeypatch.setattr(media_quota.config, 'project_max_bytes', 6 * 1024 ** 3)
    return products


def test_live_two_gib_checkout_lists_exact_platform_plan_and_shares_verified_storage(ctx, monkeypatch):
    products = configure_live_storage_two(monkeypatch)
    expected = {platform: ['storage_2'] for platform in billing.PLATFORMS}
    catalog = ctx.client.get('/api/services/catalog').json()
    assert catalog['purchase_plan_ids'] == expected
    assert catalog['checkout_environment'] == 'store'
    assert next(plan for plan in catalog['catalog']['plans'] if plan['id'] == 'storage_2')['monthly_price_cents'] == 299
    identities = []
    for product, platform in products.items():
        response = ctx.client.post('/api/services/purchase-context', json={'platform': platform})
        assert response.status_code == 200
        context = response.json()
        assert context['product_plans'] == {product: 'storage_2'}
        assert context['checkout_environment'] == 'store'
        identities.append(context['app_user_id'])
    assert len(set(identities)) == 1
    payload = provider_value('ios_storage_2_live')
    payload['subscriber']['original_app_user_id'] = identities[0]
    monkeypatch.setattr(billing, 'fetch_snapshot', lambda external_id, **kwargs:
                        billing.verified_snapshot(payload, external_id=external_id, **kwargs))
    refreshed = ctx.client.post('/api/services/refresh', json={}).json()
    assert refreshed['purchase_plan_ids'] == expected
    assert refreshed['storage']['limit_bytes'] == 2 * 1024 ** 3
    assert [(g['plan'], g['sandbox']) for g in refreshed['grants']] == [('storage_2', False)]
    with ctx.factory() as session:
        assert available_bytes(session, ctx.users[0].id) == 2 * 1024 ** 3
    ctx.actor['id'] = ctx.users[1].id
    assert ctx.client.get('/api/services/catalog').json()['grants'] == []


LIVE_REVIEW_PRODUCTS = {'ios': 'ios_storage_2_live', 'android': 'android_storage_2_live:monthly'}


def configure_store_review(monkeypatch, reviewer):
    configure_live_storage_two(monkeypatch)
    monkeypatch.setattr(core.settings, 'environment', 'production')
    monkeypatch.setattr(billing.config, 'revenuecat_secret', 'sk_review_fixture')
    monkeypatch.setattr(billing.config, 'public_checkout_enabled', False)
    monkeypatch.setattr(billing.config, 'store_review_enabled', True)
    monkeypatch.setattr(billing.config, 'store_review_user_ids', {reviewer})
    monkeypatch.setattr(billing.config, 'store_review_products', LIVE_REVIEW_PRODUCTS)


@pytest.mark.parametrize(('platform', 'store'), [('ios', 'app_store'), ('android', 'play_store')])
def test_store_review_verifies_exact_native_sandbox_purchase(ctx, monkeypatch, platform, store):
    reviewer = ctx.actor['id']
    configure_store_review(monkeypatch, reviewer)
    catalog = ctx.client.get('/api/services/catalog').json()
    assert catalog['purchase_plan_ids'] == {'ios': ['storage_2'], 'android': ['storage_2'], 'web': []}
    assert catalog['checkout_environment'] == 'store_review'
    assert next(plan for plan in catalog['catalog']['plans'] if plan['id'] == 'storage_2')['monthly_price_cents'] == 299
    route = '/api/services/purchase-context'
    assert ctx.client.post(route, json={'platform': 'web'}).status_code == 503
    product = LIVE_REVIEW_PRODUCTS[platform]
    response = ctx.client.post(route, json={'platform': platform})
    assert response.status_code == 200
    assert response.json()['product_plans'] == {product: 'storage_2'}
    assert response.json()['checkout_environment'] == 'store_review'
    identity = response.json()['app_user_id']
    payload = provider_value(product, store=store, is_sandbox=True)
    payload['subscriber']['original_app_user_id'] = identity
    monkeypatch.setattr(billing, 'fetch_snapshot', lambda external_id, **kwargs:
                        billing.verified_snapshot(payload, external_id=external_id, **kwargs))

    upgraded = ctx.client.post('/api/services/refresh', json={}).json()
    assert upgraded['storage']['limit_bytes'] == 2 * 1024 ** 3
    assert [(g['product'], g['store'], g['sandbox']) for g in upgraded['grants']] == [(product, store, True)]
    assert ctx.client.get('/api/services/catalog').json()['grants'] == upgraded['grants']

    monkeypatch.setattr(billing.config, 'store_review_user_ids', set())
    revoked = ctx.client.get('/api/services/catalog').json()
    assert revoked['storage']['limit_bytes'] == 1024 ** 3 and revoked['grants'] == []


def test_configuring_live_provider_does_not_start_public_checkout(ctx, monkeypatch):
    configure_live_storage_two(monkeypatch)
    monkeypatch.setattr(billing.config, 'public_checkout_enabled', False)
    catalog = ctx.client.get('/api/services/catalog').json()
    assert catalog['available_platforms'] == []
    assert catalog['purchase_plan_ids'] == {platform: [] for platform in billing.PLATFORMS}
    assert catalog['restore_platforms'] == list(billing.PLATFORMS)
    route = '/api/services/purchase-context'
    for platform in billing.PLATFORMS:
        assert ctx.client.post(route, json={'platform': platform}).status_code == 503
        restore = ctx.client.post(route, json={'platform': platform, 'purpose': 'restore'})
        assert restore.status_code == 200 and restore.json()['checkout_environment'] == 'store'


def test_live_checkout_rejects_a_web_sandbox_sdk_key(ctx, monkeypatch):
    configure_live_storage_two(monkeypatch)
    monkeypatch.setattr(billing.config, 'web_public_key', 'rcb_sb_fixture')
    catalog = ctx.client.get('/api/services/catalog').json()
    assert catalog['available_platforms'] == ['ios', 'android']
    assert catalog['restore_platforms'] == ['ios', 'android']
    assert ctx.client.post('/api/services/purchase-context', json={'platform': 'web'}).status_code == 503


def test_store_review_keeps_paid_access_and_restore_but_hides_ordinary_checkout(ctx, monkeypatch):
    configure_store_review(monkeypatch, ctx.actor['id'])
    ctx.actor['id'] = ctx.users[1].id
    route = '/api/services/purchase-context'
    for platform in billing.PLATFORMS:
        assert ctx.client.post(route, json={'platform': platform}).status_code == 503
    restore = ctx.client.post(route, json={'platform': 'ios', 'purpose': 'restore'})
    assert restore.status_code == 200 and restore.json()['product_plans'] == {}
    payload = provider_value(LIVE_REVIEW_PRODUCTS['ios'])
    payload['subscriber']['original_app_user_id'] = restore.json()['app_user_id']
    monkeypatch.setattr(billing, 'fetch_snapshot', lambda external_id, **kwargs:
                        billing.verified_snapshot(payload, external_id=external_id, **kwargs))
    paid = ctx.client.post('/api/services/refresh', json={}).json()
    assert paid['available_platforms'] == []
    assert paid['restore_platforms'] == list(billing.PLATFORMS)
    assert paid['storage']['limit_bytes'] == 2 * 1024 ** 3
    assert [(g['plan'], g['sandbox']) for g in paid['grants']] == [('storage_2', False)]
    payload['subscriber']['subscriptions'][LIVE_REVIEW_PRODUCTS['ios']]['is_sandbox'] = True
    assert ctx.client.post('/api/services/refresh', json={}).json()['grants'] == []


@pytest.mark.parametrize(('product', 'store', 'changes', 'alias'), [
    ('ios_storage_10', 'app_store', {}, None),
    ('web_storage_2_live', 'rc_billing', {}, None),
    (LIVE_REVIEW_PRODUCTS['android'], 'app_store', {}, None),
    (LIVE_REVIEW_PRODUCTS['ios'], 'promotional', {}, None),
    (LIVE_REVIEW_PRODUCTS['ios'], 'app_store', {}, 'ziipa_other'),
    (LIVE_REVIEW_PRODUCTS['ios'], 'app_store', {}, ''),
    (LIVE_REVIEW_PRODUCTS['ios'], 'app_store', {'refunded_at': '2026-01-01T00:00:00Z'}, None),
    (LIVE_REVIEW_PRODUCTS['ios'], 'app_store', {'expires_date': '2025-01-01T00:00:00Z'}, None),
    (LIVE_REVIEW_PRODUCTS['ios'], 'app_store', {'purchase_date': '2099-01-01T00:00:00Z'}, None),
])
def test_store_review_rejects_unrelated_receipts_and_invalid_provider_records(
        ctx, monkeypatch, product, store, changes, alias):
    reviewer = ctx.actor['id']
    configure_store_review(monkeypatch, reviewer)
    identity = 'ziipa_' + 'a' * 32
    payload = provider_value(product, store=store, is_sandbox=True, **changes)
    payload['subscriber']['original_app_user_id'] = identity if alias is None else alias
    assert billing.verified_snapshot(payload, external_id=identity, owner_id=reviewer) == {'grants': []}


@pytest.mark.parametrize(('field', 'value'), [
    ('store_review_user_ids', set()), ('store_review_products', {}),
    ('store_review_products', {'ios': 'ios_storage_10'}),
    ('allow_sandbox', True), ('test_store_enabled', True), ('storekit_sandbox_enabled', True),
    ('enabled', False), ('storage_upgrades_enabled', False), ('webhook_authorization', ''),
    ('revenuecat_secret', 'invalid'), ('ios_public_key', 'appl_'),
])
def test_store_review_fails_closed_without_its_purchase_gates(ctx, monkeypatch, field, value):
    reviewer = ctx.actor['id']
    configure_store_review(monkeypatch, reviewer)
    monkeypatch.setattr(billing.config, field, value)
    route = '/api/services/purchase-context'
    assert ctx.client.post(route, json={'platform': 'ios'}).status_code == 503
    assert ctx.client.get('/api/services/catalog').json()['purchase_plan_ids']['ios'] == []
    identity = 'ziipa_' + 'a' * 32
    payload = provider_value(LIVE_REVIEW_PRODUCTS['ios'], is_sandbox=True)
    payload['subscriber']['original_app_user_id'] = identity
    assert billing.verified_snapshot(payload, external_id=identity, owner_id=reviewer) == {'grants': []}


@pytest.mark.parametrize('gate', ['enabled', 'storage_upgrades_enabled', 'revenuecat_secret',
                                'webhook_authorization', 'ios_public_key', 'platform_review',
                                'project_capacity', 'free_already_two'])
def test_live_two_gib_needs_existing_checkout_and_capacity_gates(ctx, monkeypatch, gate):
    configure_live_storage_two(monkeypatch)
    if gate == 'platform_review':
        monkeypatch.setattr(billing.config, 'product_platforms', {})
    elif gate == 'project_capacity':
        monkeypatch.setattr(media_quota.config, 'project_max_bytes', 1024 ** 3)
    elif gate == 'free_already_two':
        monkeypatch.setattr(media_quota.config, 'owner_max_bytes', 2 * 1024 ** 3)
    else:
        monkeypatch.setattr(billing.config, gate, False if gate in ('enabled', 'storage_upgrades_enabled') else '')
    assert ctx.client.get('/api/services/catalog').json()['purchase_plan_ids']['ios'] == []
    assert ctx.client.post('/api/services/purchase-context', json={'platform': 'ios'}).status_code == 503


@pytest.mark.parametrize('product', [billing.STOREKIT_SANDBOX_PRODUCT, billing.TEST_STORE_PRODUCT,
                                   'configured_test_store', 'configured_apple_sandbox'])
def test_live_two_gib_never_repurposes_reserved_sandbox_skus(ctx, monkeypatch, product):
    configure_live_storage_two(monkeypatch)
    monkeypatch.setattr(billing.config, 'test_store_product_id', 'configured_test_store')
    monkeypatch.setattr(billing.config, 'storekit_sandbox_product_id', 'configured_apple_sandbox')
    monkeypatch.setattr(billing.config, 'product_plans', {product: 'storage_2'})
    monkeypatch.setattr(billing.config, 'product_platforms', {product: 'ios'})
    monkeypatch.setattr(billing.config, 'allow_sandbox', True)
    assert ctx.client.get('/api/services/catalog').json()['purchase_plan_ids'] == {
        platform: [] for platform in billing.PLATFORMS}
    assert ctx.client.post('/api/services/purchase-context', json={'platform': 'ios'}).status_code == 503
    for sandbox in (False, True):
        assert billing.verified_snapshot(provider_value(product, is_sandbox=sandbox)) == {'grants': []}


@pytest.mark.parametrize('mode', ['test_store', 'storekit_sandbox'])
def test_live_two_gib_never_grants_inside_an_enabled_sandbox(ctx, monkeypatch, mode):
    configure_live_storage_two(monkeypatch)
    products, platforms = billing.config.product_plans, billing.config.product_platforms
    configure = configure_test_store if mode == 'test_store' else configure_storekit_sandbox
    configure(monkeypatch, ctx.users[0].id)
    monkeypatch.setattr(billing.config, 'product_plans', products)
    monkeypatch.setattr(billing.config, 'product_platforms', platforms)
    assert billing.verified_snapshot(provider_value('ios_storage_2_live')) == {'grants': []}
    request = {'platform': 'ios', 'allow_' + mode: True}
    response = ctx.client.post('/api/services/purchase-context', json=request)
    assert response.status_code == 200
    expected = TEST_STORE_SKU if mode == 'test_store' else STOREKIT_SKU
    assert response.json()['product_plans'] == {expected: 'storage_2'}


@pytest.mark.parametrize(('store', 'platform', 'sandbox', 'allowed'), [
    ('app_store', 'ios', False, True), ('play_store', 'android', False, True),
    ('rc_billing', 'web', False, True), ('stripe', 'web', False, True),
    ('paddle', 'web', False, True), ('app_store', 'android', False, False),
    ('app_store', None, False, False), ('app_store', 'ios', True, False),
    ('test_store', 'ios', True, False),
])
def test_live_two_gib_receipts_require_real_store_and_reviewed_platform(ctx, monkeypatch, store, platform, sandbox, allowed):
    configure_live_storage_two(monkeypatch)
    monkeypatch.setattr(billing.config, 'allow_sandbox', True)
    monkeypatch.setattr(billing.config, 'product_platforms', {'ios_storage_2_live': platform} if platform else {})
    grants = billing.verified_snapshot(provider_value('ios_storage_2_live', store=store, is_sandbox=sandbox))['grants']
    assert bool(grants) is allowed


@pytest.mark.parametrize('change', [{'refunded_at': '2026-01-01T00:00:00Z'},
                                   {'expires_date': '2000-01-01T00:00:00Z'}])
def test_live_two_gib_refund_or_expiry_revokes_quota_without_deleting_media(ctx, monkeypatch, change):
    configure_live_storage_two(monkeypatch)
    item = image(ctx)
    identity = ctx.client.post('/api/services/purchase-context', json={'platform': 'ios'}).json()['app_user_id']
    payload = provider_value('ios_storage_2_live')
    payload['subscriber']['original_app_user_id'] = identity
    monkeypatch.setattr(billing, 'fetch_snapshot', lambda external_id, **kwargs:
                        billing.verified_snapshot(payload, external_id=external_id, **kwargs))
    assert ctx.client.post('/api/services/refresh', json={}).json()['storage']['limit_bytes'] == 2 * 1024 ** 3
    payload['subscriber']['subscriptions']['ios_storage_2_live'].update(change)
    response = ctx.client.post('/api/services/webhooks/revenuecat',
        json={'event': {'type': 'CANCELLATION', 'app_user_id': identity}},
        headers={'Authorization': billing.config.webhook_authorization})
    assert response.status_code == 200
    catalog = ctx.client.get('/api/services/catalog').json()
    assert catalog['grants'] == [] and catalog['storage']['limit_bytes'] == 1024 ** 3
    with ctx.factory() as session:
        assert session.get(creator.CreatorMedia, item) is not None


def test_purchase_plan_ids_are_scoped_to_sandbox_tester_and_identity(ctx, monkeypatch):
    configure_storekit_sandbox(monkeypatch, ctx.users[0].id)
    expected = {'ios': ['storage_2'], 'android': [], 'web': []}
    assert ctx.client.get('/api/services/catalog').json()['purchase_plan_ids'] == expected
    ctx.actor['id'] = ctx.users[1].id
    empty = {platform: [] for platform in billing.PLATFORMS}
    assert ctx.client.get('/api/services/catalog').json()['purchase_plan_ids'] == empty
    with ctx.factory() as session:
        session.add(billing.BillingAccount(owner_id=ctx.users[0].id, external_id='ziipa_wrong_environment'))
        session.commit()
    ctx.actor['id'] = ctx.users[0].id
    assert ctx.client.get('/api/services/catalog').json()['purchase_plan_ids'] == empty


@pytest.mark.parametrize('platform', ['linux', 123, [], {}, None])
def test_wrong_purchase_platform_has_a_validation_error(ctx, platform):
    assert ctx.client.post('/api/services/purchase-context', json={'platform': platform}).status_code == 422


@pytest.mark.parametrize('disabled_setting', ['storage_upgrades_enabled', 'webhook_authorization',
                                              'unbounded_project', 'owner_already_covers_plan'])
def test_checkout_requires_enabled_fulfillment_and_webhook(ctx, monkeypatch, disabled_setting):
    configure_storage_purchases(monkeypatch)
    if disabled_setting == 'unbounded_project':
        monkeypatch.setattr(media_quota.config, 'project_max_bytes', 0)
    elif disabled_setting == 'owner_already_covers_plan':
        monkeypatch.setattr(media_quota.config, 'owner_max_bytes', 50 * 1024 ** 3)
    else:
        monkeypatch.setattr(billing.config, disabled_setting, False if disabled_setting == 'storage_upgrades_enabled' else '')
    assert ctx.client.get('/api/services/catalog').json()['available_platforms'] == []
    assert ctx.client.post('/api/services/purchase-context', json={'platform': 'web'}).status_code == 503


TEST_STORE_SKU = 'ziipa_storage_2_monthly'


def configure_test_store(monkeypatch, owner_id):
    for field, value in {
        'enabled': True,
        'allow_sandbox': True,
        'storage_upgrades_enabled': True,
        'revenuecat_secret': 'sk_fixture',
        'webhook_authorization': 'Bearer ' + 'x' * 40,
        'product_plans': {},
        'test_store_enabled': True,
        'test_store_public_key': 'test_fixture',
        'test_store_product_id': TEST_STORE_SKU,
        'test_store_user_ids': {owner_id},
    }.items():
        monkeypatch.setattr(billing.config, field, value)
    monkeypatch.setattr(core.settings, 'environment', 'staging')
    monkeypatch.setattr(media_quota.config, 'owner_max_bytes', 1024 ** 3)
    monkeypatch.setattr(media_quota.config, 'project_max_bytes', 6 * 1024 ** 3)


def test_allowlisted_sandbox_checkout_and_verified_storage_are_shared_across_clients(ctx, monkeypatch):
    owner_id = ctx.users[0].id
    configure_test_store(monkeypatch, owner_id)
    initial = ctx.client.get('/api/services/catalog').json()
    platforms = ['ios', 'android', 'web']
    assert initial['checkout_environment'] == 'test_store'
    assert initial['available_platforms'] == initial['restore_platforms'] == platforms
    assert next(plan for plan in initial['catalog']['plans'] if plan['id'] == 'storage_2')['storage_gib'] == 2
    assert initial['storage']['limit_bytes'] == 1024 ** 3
    assert ctx.client.post('/api/services/purchase-context', json={'platform': 'ios'}).status_code == 503

    contexts = [ctx.client.post('/api/services/purchase-context', json={
        'platform': platform, 'allow_test_store': True}).json() for platform in platforms]
    identity = contexts[0]['app_user_id']
    assert all(context['app_user_id'] == identity and context['checkout_environment'] == 'test_store'
               and context['public_key'] == 'test_fixture'
               and context['product_plans'] == {TEST_STORE_SKU: 'storage_2'} for context in contexts)

    received = []
    payload = provider_value(TEST_STORE_SKU, store='test_store', is_sandbox=True)
    payload['subscriber']['original_app_user_id'] = identity
    real_client = httpx.Client

    def subscriber(request):
        received.append(request)
        assert request.url.host == 'api.revenuecat.com'
        assert request.url.path == '/v1/subscribers/' + identity
        assert request.headers['authorization'] == 'Bearer sk_fixture'
        return httpx.Response(200, json=payload)

    monkeypatch.setattr(billing.httpx, 'Client',
                        lambda **options: real_client(transport=httpx.MockTransport(subscriber), **options))
    verified = ctx.client.post('/api/services/refresh', json={}).json()
    assert len(received) == 1
    assert verified['storage']['limit_bytes'] == 2 * 1024 ** 3
    assert [(grant['plan'], grant['store'], grant['sandbox']) for grant in verified['grants']] == [
        ('storage_2', 'test_store', True)]
    for platform in platforms:
        restored = ctx.client.post('/api/services/purchase-context', json={
            'platform': platform, 'purpose': 'restore', 'allow_test_store': True}).json()
        assert restored['app_user_id'] == identity and restored['product_plans'] == {}
        assert ctx.client.get('/api/services/catalog').json()['storage']['limit_bytes'] == 2 * 1024 ** 3
    with ctx.factory() as session:
        assert available_bytes(session, owner_id) == 2 * 1024 ** 3

    ctx.actor['id'] = ctx.users[1].id
    unlisted = ctx.client.get('/api/services/catalog').json()
    assert unlisted['grants'] == [] and unlisted['available_platforms'] == []
    assert unlisted['storage']['limit_bytes'] == 1024 ** 3
    assert 'storage_2' not in [plan['id'] for plan in unlisted['catalog']['plans']]
    assert ctx.client.post('/api/services/purchase-context', json={
        'platform': 'web', 'allow_test_store': True}).status_code == 503
    assert ctx.client.post('/api/services/refresh', json={}).status_code == 503

    ctx.actor['id'] = owner_id
    monkeypatch.setattr(core.settings, 'environment', 'production')
    production = ctx.client.get('/api/services/catalog').json()
    assert production['checkout_environment'] is None and production['grants'] == []
    assert production['storage']['limit_bytes'] == 1024 ** 3
    assert ctx.client.post('/api/services/purchase-context', json={
        'platform': 'android', 'allow_test_store': True}).status_code == 503


def test_test_store_receipts_require_exact_product_account_store_and_sandbox(ctx, monkeypatch):
    owner_id = ctx.users[0].id
    configure_test_store(monkeypatch, owner_id)
    identity = 'ziipa_sandbox_fixture'
    for product, store, sandbox, original, owner in (
        (TEST_STORE_SKU, 'test_store', False, identity, owner_id),
        (TEST_STORE_SKU, 'app_store', True, identity, owner_id),
        (TEST_STORE_SKU, 'test_store', True, 'anonymous', owner_id),
        (TEST_STORE_SKU, 'test_store', True, identity, ctx.users[1].id),
        ('other_test_product', 'test_store', True, identity, owner_id),
    ):
        snapshot = provider_value(product, store=store, is_sandbox=sandbox)
        snapshot['subscriber']['original_app_user_id'] = original
        assert billing.verified_snapshot(snapshot, external_id=identity, owner_id=owner) == {'grants': []}

    same = provider_value(TEST_STORE_SKU, store='test_store', is_sandbox=True)
    same['subscriber']['original_app_user_id'] = identity
    for field, value in (
        ('allow_sandbox', False), ('test_store_user_ids', set()),
        ('webhook_authorization', ''), ('test_store_public_key', 'rcb_fixture'),
        ('revenuecat_secret', 'test_fixture'), ('product_plans', {TEST_STORE_SKU: 'storage_10'}),
    ):
        with monkeypatch.context() as disabled:
            disabled.setattr(billing.config, field, value)
            assert billing.verified_snapshot(same, external_id=identity, owner_id=owner_id) == {'grants': []}
            assert ctx.client.post('/api/services/purchase-context', json={
                'platform': 'web', 'allow_test_store': True}).status_code == 503


def test_test_store_checks_actual_capacity_and_never_falls_back_to_live_checkout(ctx, monkeypatch):
    configure_storage_purchases(monkeypatch)
    production_plans = billing.config.product_plans
    configure_test_store(monkeypatch, ctx.users[0].id)
    monkeypatch.setattr(billing.config, 'product_plans', production_plans)
    monkeypatch.setattr(media_quota.config, 'project_max_bytes', 1024 ** 3)
    assert ctx.client.get('/api/services/catalog').json()['available_platforms'] == []
    assert ctx.client.post('/api/services/purchase-context', json={
        'platform': 'ios', 'allow_test_store': True}).status_code == 503

    monkeypatch.setattr(media_quota.config, 'project_max_bytes', 50 * 1024 ** 3)
    assert ctx.client.post('/api/services/purchase-context', json={'platform': 'ios'}).status_code == 503
    monkeypatch.setattr(core.settings, 'environment', 'production')
    assert ctx.client.get('/api/services/catalog').json()['checkout_environment'] == 'store'
    assert ctx.client.post('/api/services/purchase-context', json={
        'platform': 'ios', 'allow_test_store': True}).status_code == 503
    regular = ctx.client.post('/api/services/purchase-context', json={'platform': 'ios'}).json()
    assert regular['checkout_environment'] == 'store' and regular['public_key'] == 'appl_fixture'
    assert regular['product_plans'] == {'ios_storage_10': 'storage_10'}
    assert billing.verified_snapshot(provider_value('ios_storage_10'))['grants'][0]['plan'] == 'storage_10'


STOREKIT_SKU = 'ziipa_storage_2_sandbox_monthly'
STOREKIT_TEST_ID = 'ziipa-storekit:' + 'a' * 32


def configure_storekit_sandbox(monkeypatch, owner_id):
    for field, value in {
        'enabled': True,
        'allow_sandbox': True,
        'storage_upgrades_enabled': True,
        'revenuecat_secret': 'sk_fixture',
        'webhook_authorization': 'Bearer ' + 'x' * 40,
        'product_plans': {},
        'storekit_sandbox_enabled': True,
        'storekit_sandbox_public_key': 'appl_sandbox_fixture',
        'storekit_sandbox_product_id': STOREKIT_SKU,
        'storekit_sandbox_user_ids': {owner_id},
    }.items():
        monkeypatch.setattr(billing.config, field, value)
    monkeypatch.setattr(core.settings, 'environment', 'staging')
    monkeypatch.setattr(media_quota.config, 'owner_max_bytes', 1024 ** 3)
    monkeypatch.setattr(media_quota.config, 'project_max_bytes', 6 * 1024 ** 3)


def test_storekit_sandbox_verifies_ios_purchase_for_all_signed_in_clients(ctx, monkeypatch):
    owner_id = ctx.users[0].id
    configure_storekit_sandbox(monkeypatch, owner_id)
    catalog = ctx.client.get('/api/services/catalog').json()
    assert catalog['checkout_environment'] == 'storekit_sandbox'
    assert catalog['available_platforms'] == catalog['restore_platforms'] == ['ios']
    assert next(plan for plan in catalog['catalog']['plans'] if plan['id'] == 'storage_2')['monthly_price_cents'] == 0
    assert catalog['storage']['limit_bytes'] == 1024 ** 3

    route = '/api/services/purchase-context'
    opted_in = {'platform': 'ios', 'allow_storekit_sandbox': True}
    for request in ({'platform': 'ios'}, {**opted_in, 'platform': 'android'},
                    {**opted_in, 'platform': 'web'}, {**opted_in, 'allow_test_store': True}):
        assert ctx.client.post(route, json=request).status_code == 503
    assert ctx.client.post(route, json={**opted_in, 'allow_storekit_sandbox': 'true'}).status_code == 422
    context = ctx.client.post(route, json=opted_in).json()
    assert context['checkout_environment'] == 'storekit_sandbox'
    assert context['product_plans'] == {STOREKIT_SKU: 'storage_2'}
    assert context['public_key'] == 'appl_sandbox_fixture'
    identity = context['app_user_id']
    assert identity.startswith('ziipa-storekit:') and len(identity) == 47
    restored = ctx.client.post(route, json={**opted_in, 'purpose': 'restore'}).json()
    assert restored['app_user_id'] == identity and restored['product_plans'] == {}

    payload = provider_value(STOREKIT_SKU, store='app_store', is_sandbox=True)
    payload['subscriber']['original_app_user_id'] = identity
    requested = []
    real_client = httpx.Client

    def subscriber(request):
        requested.append(request)
        assert request.url.host == 'api.revenuecat.com'
        assert request.url.path == '/v1/subscribers/' + identity
        assert request.headers['authorization'] == 'Bearer sk_fixture'
        return httpx.Response(200, json=payload)

    monkeypatch.setattr(billing.httpx, 'Client',
                        lambda **options: real_client(transport=httpx.MockTransport(subscriber), **options))
    expected = [('storage_2', STOREKIT_SKU, 'app_store', True)]
    for platform in ('ios', 'android', 'web'):
        result = ctx.client.post('/api/services/refresh', json={'platform': platform}).json()
        assert [(grant['plan'], grant['product'], grant['store'], grant['sandbox'])
                for grant in result['grants']] == expected
        assert result['storage']['limit_bytes'] == 2 * 1024 ** 3
    assert len(requested) == 3
    assert ctx.client.get('/api/services/catalog').json()['storage']['limit_bytes'] == 2 * 1024 ** 3
    with ctx.factory() as session:
        assert available_bytes(session, owner_id) == 2 * 1024 ** 3

    ctx.actor['id'] = ctx.users[1].id
    assert ctx.client.post(route, json=opted_in).status_code == 503
    assert ctx.client.post('/api/services/refresh', json={}).status_code == 503
    unlisted = ctx.client.get('/api/services/catalog').json()
    assert unlisted['checkout_environment'] is None and unlisted['grants'] == []
    assert 'storage_2' not in [plan['id'] for plan in unlisted['catalog']['plans']]
    ctx.actor['id'] = owner_id

    payload['subscriber']['subscriptions'][STOREKIT_SKU]['refunded_at'] = datetime.now(timezone.utc).isoformat()
    headers = {'Authorization': billing.config.webhook_authorization}
    wrong_namespace = {'event': {'type': 'CANCELLATION', 'app_user_id': 'ziipa_' + 'a' * 32}}
    assert ctx.client.post('/api/services/webhooks/revenuecat', json=wrong_namespace, headers=headers).status_code == 200
    assert len(requested) == 3
    event = {'event': {'type': 'CANCELLATION', 'app_user_id': identity}}
    assert ctx.client.post('/api/services/webhooks/revenuecat', json=event, headers=headers).status_code == 200
    refunded = ctx.client.get('/api/services/catalog').json()
    assert refunded['grants'] == [] and refunded['storage']['limit_bytes'] == 1024 ** 3
    assert len(requested) == 4


@pytest.mark.parametrize(('product', 'store', 'sandbox', 'original'), [
    (STOREKIT_SKU, 'app_store', False, STOREKIT_TEST_ID),
    (STOREKIT_SKU, 'app_store', 'true', STOREKIT_TEST_ID),
    (STOREKIT_SKU, 'play_store', True, STOREKIT_TEST_ID),
    (STOREKIT_SKU, 'app_store', True, None),
    (STOREKIT_SKU, 'app_store', True, 'ziipa-storekit:' + 'b' * 32),
    (STOREKIT_SKU, 'app_store', True, 'ziipa_' + 'a' * 32),
    (STOREKIT_SKU, 'app_store', True, '$RCAnonymousID:aliased'),
    ('different_monthly_sku', 'app_store', True, STOREKIT_TEST_ID),
])
def test_storekit_sandbox_rejects_wrong_product_store_receipt_or_account(
    ctx, monkeypatch, product, store, sandbox, original,
):
    owner_id = ctx.users[0].id
    configure_storekit_sandbox(monkeypatch, owner_id)
    snapshot = provider_value(product, store=store, is_sandbox=sandbox)
    snapshot['subscriber']['original_app_user_id'] = original
    assert billing.verified_snapshot(snapshot, external_id=STOREKIT_TEST_ID, owner_id=owner_id) == {'grants': []}


def test_storekit_sandbox_reserves_its_sku_and_keeps_modes_isolated(ctx, monkeypatch):
    configure_storage_purchases(monkeypatch)
    regular_products = dict(billing.config.product_plans)
    configure_storekit_sandbox(monkeypatch, ctx.users[0].id)
    opted_in = {'platform': 'ios', 'allow_storekit_sandbox': True}
    route = '/api/services/purchase-context'
    assert ctx.client.post(route, json=opted_in).status_code == 200
    for field, value in (
        ('test_store_enabled', True), ('storekit_sandbox_user_ids', set()), ('webhook_authorization', ''),
        ('revenuecat_secret', 'test_fixture'), ('allow_sandbox', False),
        ('storekit_sandbox_product_id', 'different_monthly_sku'),
        ('storekit_sandbox_public_key', 'test_fixture'),
    ):
        with monkeypatch.context() as invalid:
            invalid.setattr(billing.config, field, value)
            assert ctx.client.post(route, json=opted_in).status_code == 503
            assert ctx.client.post(route, json={'platform': 'ios'}).status_code == 503
    monkeypatch.setattr(media_quota.config, 'project_max_bytes', 1024 ** 3)
    assert ctx.client.post(route, json=opted_in).status_code == 503
    monkeypatch.setattr(media_quota.config, 'project_max_bytes', 50 * 1024 ** 3)

    monkeypatch.setattr(billing.config, 'product_plans', {
        **regular_products, STOREKIT_SKU: 'storage_10',
    })
    monkeypatch.setattr(billing.config, 'product_platforms', {
        **billing.config.product_platforms, STOREKIT_SKU: 'ios',
    })
    assert ctx.client.post(route, json=opted_in).status_code == 503
    assert ctx.client.post(route, json={'platform': 'ios'}).status_code == 503

    monkeypatch.setattr(core.settings, 'environment', 'production')
    assert ctx.client.post(route, json=opted_in).status_code == 503
    assert ctx.client.post(route, json={'platform': 'ios'}).status_code == 409
    ctx.actor['id'] = ctx.users[1].id
    ordinary = ctx.client.post(route, json={'platform': 'ios'}).json()
    assert ordinary['app_user_id'].startswith('ziipa_')
    assert ordinary['checkout_environment'] == 'store'
    assert ordinary['public_key'] == 'appl_fixture'
    assert ordinary['product_plans'] == {'ios_storage_10': 'storage_10'}
    assert billing.verified_snapshot(provider_value(STOREKIT_SKU, is_sandbox=True)) == {'grants': []}
    assert billing.verified_snapshot(provider_value('ios_storage_10'))['grants'][0]['plan'] == 'storage_10'


def test_storekit_sandbox_allows_shared_test_store_sku_with_separate_customer_namespace(ctx, monkeypatch):
    owner_id = ctx.users[0].id
    configure_test_store(monkeypatch, owner_id)
    monkeypatch.setattr(billing.config, 'test_store_product_id', STOREKIT_SKU)
    route = '/api/services/purchase-context'
    test_store = ctx.client.post(route, json={'platform': 'ios', 'allow_test_store': True}).json()
    assert test_store['product_plans'] == {STOREKIT_SKU: 'storage_2'}
    ordinary_identity = test_store['app_user_id']
    assert ordinary_identity.startswith('ziipa_')
    test_receipt = provider_value(STOREKIT_SKU, store='test_store', is_sandbox=True)
    test_receipt['subscriber']['original_app_user_id'] = ordinary_identity
    assert billing.verified_snapshot(test_receipt, external_id=ordinary_identity,
                                     owner_id=owner_id)['grants'][0]['plan'] == 'storage_2'

    # A different environment's mapping cannot be rewritten or used for Apple verification.
    configure_storekit_sandbox(monkeypatch, owner_id)
    monkeypatch.setattr(billing.config, 'test_store_enabled', False)
    assert ctx.client.get('/api/services/catalog').json()['available_platforms'] == []
    assert ctx.client.post(route, json={
        'platform': 'ios', 'allow_storekit_sandbox': True}).status_code == 409
    spoofed = provider_value(STOREKIT_SKU, store='app_store', is_sandbox=True)
    spoofed['subscriber']['original_app_user_id'] = ordinary_identity
    assert billing.verified_snapshot(spoofed, external_id=ordinary_identity, owner_id=owner_id) == {'grants': []}
    with ctx.factory() as session:
        assert session.get(billing.BillingAccount, owner_id).external_id == ordinary_identity


def test_provider_store_must_match_reviewed_platform_and_original_ziipa_account(ctx, monkeypatch):
    configure_storage_purchases(monkeypatch)
    assert billing.verified_snapshot(provider_value('ios_storage_10', store='play_store')) == {'grants': []}
    assert billing.verified_snapshot(provider_value('web_storage_50', store='rc_billing'))['grants'][0]['plan'] == 'storage_50'
    assert billing.verified_snapshot(provider_value('legacy_storage_10'))['grants'][0]['plan'] == 'storage_10'
    snapshot = provider_value('ios_storage_10')
    snapshot['subscriber']['original_app_user_id'] = 'ziipa_other'
    assert billing.verified_snapshot(snapshot, external_id='ziipa_self')['grants'] == []


@pytest.mark.parametrize(('subscription_plan', 'entitlement_plan', 'granted'), [
    ('monthly', 'monthly', True), ('monthly', None, True), ('yearly', 'monthly', False),
    (None, 'monthly', False), ('yearly', 'yearly', False),
])
def test_google_base_plan_is_bound_to_the_exact_configured_sku(
    ctx, monkeypatch, subscription_plan, entitlement_plan, granted,
):
    configure_storage_purchases(monkeypatch)
    snapshot = provider_value('android_storage_10', store='play_store',
                              product_plan_identifier=subscription_plan)
    snapshot['subscriber']['entitlements']['creator']['product_plan_identifier'] = entitlement_plan
    grants = billing.verified_snapshot(snapshot)['grants']
    assert [grant['product'] for grant in grants] == (['android_storage_10:monthly'] if granted else [])


@pytest.mark.parametrize('provider_outcome', ['renewed', 'refunded', 'unavailable'])
def test_storage_admission_refreshes_expired_entitlements_before_locking(ctx, monkeypatch, provider_outcome):
    configure_storage_purchases(monkeypatch)
    owner = ctx.users[0].id
    now = datetime.now(timezone.utc)
    with ctx.factory() as session:
        row = billing.account(session, owner)
        row.snapshot = billing.verified_snapshot(provider_value('ios_storage_10', now - timedelta(days=1, minutes=2)),
                                                 now - timedelta(minutes=3))
        row.verified_at = now - timedelta(minutes=3)
        session.commit()
        provider_id = row.external_id
    calls = []
    original_lock = media_quota.lock_admission

    def fetch(external_id, *, owner_id):
        calls.append('fetch')
        assert external_id == provider_id
        if provider_outcome == 'unavailable':
            raise HTTPException(503)
        changed = {'refunded_at': now.isoformat()} if provider_outcome == 'refunded' else {}
        return billing.verified_snapshot(provider_value('ios_storage_10', now, **changed))

    def lock(*args, **kwargs):
        calls.append('lock')
        return original_lock(*args, **kwargs)

    monkeypatch.setattr(billing, 'fetch_snapshot', fetch)
    monkeypatch.setattr(media_quota, 'lock_admission', lock)
    with ctx.factory() as session:
        media_quota.lock_storage_admission(session, owner)
        expected = (10 if provider_outcome == 'renewed' else 1) * 1024 ** 3
        assert available_bytes(session, owner) == expected
        session.commit()
    assert calls == ['fetch', 'lock']


def test_storage_refresh_does_not_overwrite_a_more_recent_webhook(ctx, monkeypatch):
    configure_storage_purchases(monkeypatch)
    owner = ctx.users[0].id
    now = datetime.now(timezone.utc)
    grant = billing.verified_snapshot(provider_value('ios_storage_10', now))
    with ctx.factory() as session:
        row = billing.account(session, owner)
        row.snapshot = grant
        row.verified_at = now - timedelta(minutes=16)
        session.commit()
        monkeypatch.setattr(billing, 'fetch_snapshot', lambda _, **kwargs: grant)
        prepared = billing.prepare_storage_refresh(session, owner)
        assert prepared is not None
        row.snapshot = {'grants': []}
        row.verified_at = now
        session.commit()
        billing.apply_storage_refresh(session, owner, prepared)
        assert session.get(billing.BillingAccount, owner).snapshot == {'grants': []}


def test_webhook_auth_and_replay_use_latest_provider_truth_not_event_claims(ctx, monkeypatch):
    monkeypatch.setattr(billing.config, 'enabled', True)
    monkeypatch.setattr(billing.config, 'revenuecat_secret', 'test-secret')
    monkeypatch.setattr(billing.config, 'webhook_authorization', 'Bearer ' + 'x' * 40)
    with ctx.factory() as session:
        row = billing.account(session, ctx.users[0].id); session.commit(); identity = row.external_id
    body = {'event': {'app_user_id': identity, 'type': 'INITIAL_PURCHASE', 'entitlement_ids': ['studio']}}
    assert ctx.client.post('/api/services/webhooks/revenuecat', json=body).status_code == 401
    monkeypatch.setattr(billing, 'fetch_snapshot', lambda _, **kwargs: {'grants': []})
    headers = {'Authorization': 'Bearer ' + 'x' * 40}
    for _ in range(2): assert ctx.client.post('/api/services/webhooks/revenuecat', json=body, headers=headers).status_code == 200
    assert ctx.client.get('/api/services/catalog').json()['grants'] == []


def test_webhook_can_reconcile_an_original_ziipa_identity_from_aliases(ctx, monkeypatch):
    configure_storage_purchases(monkeypatch)
    with ctx.factory() as session:
        row = billing.account(session, ctx.users[0].id)
        session.commit()
        identity = row.external_id
    seen = []

    def fetch(external_id, *, owner_id):
        seen.append(external_id)
        return billing.verified_snapshot(provider_value('ios_storage_10'))

    monkeypatch.setattr(billing, 'fetch_snapshot', fetch)
    aliases = [identity, *(f'$RCAnonymousID:previous-{index}' for index in range(25))]
    event = {'event': {'app_user_id': '$RCAnonymousID:linked', 'aliases': aliases,
                       'type': 'RENEWAL', 'entitlement_ids': ['studio']}}
    headers = {'Authorization': billing.config.webhook_authorization}
    assert ctx.client.post('/api/services/webhooks/revenuecat', json=event, headers=headers).status_code == 200
    assert seen == [identity]
    assert ctx.client.get('/api/services/catalog').json()['grants'][0]['plan'] == 'storage_10'


def test_store_export_and_delete_remove_public_photos_and_purchase_mapping(ctx):
    published(ctx)
    with ctx.factory() as session:
        assert len(market.export_store(session, ctx.users[0].id)['listings']) == 1
        billing.account(session, ctx.users[0].id)
        market.delete_store(session, ctx.users[0].id); billing.delete_billing(session, ctx.users[0].id); session.commit()
        assert session.scalar(select(market.StoreListing)) is None
        assert session.get(billing.BillingAccount, ctx.users[0].id) is None
    assert ctx.client.get('/api/store/listings').json()['items'] == []


def test_services_are_proposals_and_no_checkout_when_not_configured(ctx):
    result = ctx.client.get('/api/services/catalog').json()
    assert result['billing_enabled'] is False and result['catalog']['pricing_status'] == 'draft'
    assert ctx.client.post('/api/services/purchase-context', json={'platform': 'ios', 'plan': 'studio'}).status_code == 503
    assert ctx.client.post('/api/services/refresh', json={'entitlement': 'studio'}).status_code == 503
