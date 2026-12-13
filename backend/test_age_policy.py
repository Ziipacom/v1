"""Registration and age-receipt integration tests on isolated stores."""
from datetime import datetime, timezone
import re
from types import SimpleNamespace

import pytest
from alembic import command
from fastapi.testclient import TestClient
from pydantic import ValidationError
from sqlalchemy import create_engine, func, inspect, select
from sqlalchemy.orm import sessionmaker
from sqlalchemy.pool import StaticPool

import app as main
import account_services
import age_policy
import mobile_api
from render_migrate import ensure_schema_ready, migration_config, upgrade_database
from test_notification_integration import Cache


WEB = '/api/auth/register'
NATIVE = '/api/mobile/auth/register'
REQUIREMENTS = '/api/auth/registration-requirements'
CONFIRM = '/api/auth/confirm-age'
PASSWORD = 'isolated-age-test-password-2026'


class Clock(datetime):
    @classmethod
    def now(cls, tz=None):
        return datetime(2026, 12, 11, 12, tzinfo=timezone.utc).astimezone(tz)


class SessionCache(Cache):
    def eval(self, *args):
        return 1

    def sadd(self, key, value):
        self.sets.setdefault(key, set()).add(value)
        return self

    def expire(self, *args):
        return self


@pytest.fixture
def h(monkeypatch):
    engine = create_engine('sqlite://', poolclass=StaticPool, connect_args={'check_same_thread': False})
    main.Base.metadata.create_all(engine)
    sessions = sessionmaker(engine)
    session_cache = SessionCache()

    def db():
        with sessions() as session:
            yield session

    monkeypatch.setattr(age_policy, 'datetime', Clock)
    monkeypatch.setattr(main, 'cache', session_cache)
    monkeypatch.setattr(account_services, 'cache', session_cache)
    monkeypatch.setattr(mobile_api, 'cache', session_cache)
    monkeypatch.setattr(main.settings, 'age_gate_enabled', True)
    monkeypatch.setattr(main.settings, 'teen_registration_enabled', True)
    monkeypatch.setattr(main.settings, 'require_email_verification', False)
    monkeypatch.setattr(account_services, 'send_email', lambda *args: None)
    monkeypatch.setitem(main.app.dependency_overrides, main.db, db)
    client = TestClient(main.app)
    try:
        yield SimpleNamespace(client=client, sessions=sessions)
    finally:
        client.close()
        engine.dispose()


def identity(email='age-fixture@example.com'):
    return {'name': 'Age fixture', 'email': email, 'password': PASSWORD}


def eligibility(dob='2013-12-11'):
    return {'eligibility_contract': 'eligibility-v2', 'date_of_birth': dob,
            'accepted_policies': True, 'policy_version': '2026-12-12'}


def legacy_native():
    return {'accepted_policies': True, 'adult_confirmed': True, 'policy_version': '2026-08-31'}


def own_headers(response):
    token = response.json().get('access_token')
    return {'Authorization': f'Bearer {token}'} if token else {}


@pytest.mark.parametrize('path', [WEB, NATIVE])
@pytest.mark.parametrize(('dob', 'band'), [('2013-12-11', '13-15'), ('2010-12-11', '16-17'), ('2008-12-11', '18+')])
def test_v2_registration_classifies_exact_birthdays_and_retains_only_band_metadata(h, path, dob, band):
    requirements = h.client.get(REQUIREMENTS)
    assert requirements.json() == {'contract': 'eligibility-v2', 'policy_version': '2026-12-12', 'minimum_age': 13}
    assert requirements.headers['cache-control'] == 'private, no-store'
    result = h.client.post(path, json={**identity(), **eligibility(dob)})
    assert result.status_code == 201, result.text
    own = h.client.get('/api/me', headers=own_headers(result))
    assert own.status_code == 200 and own.json()['age_band'] == band
    assert own.json()['teen_restricted'] is (band != '18+')
    assert dob not in result.text and dob not in own.text
    if path == NATIVE:
        assert result.json()['user']['age_band'] == band
        assert result.json()['user']['teen_restricted'] is (band != '18+')
    else:
        assert set(result.json()) == {'email', 'name', 'email_verified'}
    with h.sessions() as session:
        receipt = session.get(main.AccountAgeAttestation, own.json()['id'])
        assert receipt.age_band == band and receipt.eligibility_contract == 'eligibility-v2'
        assert receipt.policy_version == '2026-12-12' and receipt.attested_at is not None
        assert session.get(mobile_api.PolicyAcceptance, receipt.owner_id) is None
        if band != '18+':
            assert session.get(account_services.AccountState, receipt.owner_id).privacy == {
                'profile_visibility': 'private', 'discoverable': False,
                'personalized_feeds': False, 'marketing_emails': False,
            }


@pytest.mark.parametrize('path', [WEB, NATIVE])
def test_underage_future_invalid_and_mixed_payloads_never_create_accounts_or_echo_dob(h, path):
    candidates = [('2013-12-12', {}, 403), ('2027-01-01', {}, 422), ('2011-02-29', {}, 422),
                  ('2013-1-01', {}, 422), ('2010-12-15', {'adult_confirmed': True}, 422),
                  ('2010-12-15', {'accepted_policies': False}, 422),
                  ('2010-12-15', {'policy_version': '2026-12-11'}, 422),
                  ('2010-12-15', {'accepted_policies': 1}, 422),
                  ('2010-12-15', {'policy_version': '2026-08-31'}, 422)]
    for dob, changes, expected in candidates:
        response = h.client.post(path, json={**identity(), **eligibility(dob), **changes})
        assert response.status_code == expected, response.text
        assert dob not in response.text
        assert 'access_token' not in response.text and 'set-cookie' not in response.headers
    broken = h.client.post(path, content='{"date_of_birth":"2013-12-11",',
                           headers={'Content-Type': 'application/json'})
    assert broken.status_code == 422 and '2013-12-11' not in broken.text
    with h.sessions() as session:
        assert session.scalar(select(func.count()).select_from(main.User)) == 0
        assert session.scalar(select(func.count()).select_from(main.AccountAgeAttestation)) == 0


@pytest.mark.parametrize('path', [WEB, NATIVE])
def test_adult_only_gate_preserves_adult_v2_and_requires_update_for_legacy_signup(h, monkeypatch, path):
    monkeypatch.setattr(main.settings, 'teen_registration_enabled', False)
    assert h.client.get(REQUIREMENTS).json()['minimum_age'] == 18
    old = legacy_native() if path == NATIVE else {}
    assert h.client.post(path, json={**identity(), **old}).status_code == 409
    assert h.client.post(path, json={**identity(), **eligibility('2008-12-12')}).status_code == 403
    assert h.client.post(path, json={**identity(), **eligibility('2008-12-11')}).status_code == 201


@pytest.mark.parametrize('path', [WEB, NATIVE])
def test_v2_keeps_email_verification_required_before_any_session(h, monkeypatch, path):
    messages = []
    monkeypatch.setattr(main.settings, 'require_email_verification', True)
    monkeypatch.setattr(account_services, 'send_email', lambda *message: messages.append(message))
    account = identity()
    response = h.client.post(path, json={**account, **eligibility()})
    assert response.status_code == 201 and response.json()['verification_required'] is True
    assert 'set-cookie' not in response.headers and 'access_token' not in response.json()
    login = path.removesuffix('register') + 'login'
    credentials = {'email': account['email'], 'password': PASSWORD}
    assert h.client.post(login, json=credentials).status_code == 403
    assert h.client.get('/api/me').status_code == 401
    token = re.search(r'token=([^\s]+)', messages[-1][2]).group(1)
    assert h.client.post('/api/auth/verify-email', json={'token': token}).status_code == 200
    signed_in = h.client.post(login, json=credentials)
    assert signed_in.status_code == 200
    assert h.client.get('/api/me', headers=own_headers(signed_in)).json()['age_band'] == '13-15'


def test_both_legacy_sessions_survive_gate_rollout_and_only_unclassified_account_can_confirm(h, monkeypatch):
    monkeypatch.setattr(main.settings, 'teen_registration_enabled', False)
    monkeypatch.setattr(main.settings, 'age_gate_enabled', False)
    web = h.client.post(WEB, json=identity('old-web@example.com'))
    assert web.status_code == 201
    native = h.client.post(NATIVE, json={**identity('old-native@example.com'), **legacy_native()})
    assert native.status_code == 201
    web_id = h.client.get('/api/me').json()['id']
    native_id = h.client.get('/api/me', headers=own_headers(native)).json()['id']
    assert h.client.get('/api/me').json()['teen_restricted'] is False

    monkeypatch.setattr(main.settings, 'age_gate_enabled', True)
    monkeypatch.setattr(main.settings, 'teen_registration_enabled', True)
    assert h.client.get('/api/me').json()['age_band'] == 'unknown'
    assert h.client.get('/api/me').json()['teen_restricted'] is False
    still_signed_in = h.client.get('/api/me', headers=own_headers(native))
    assert still_signed_in.json()['age_band'] == '18+' and still_signed_in.json()['teen_restricted'] is False
    assert h.client.post(CONFIRM, json=eligibility(), headers=own_headers(native)).status_code == 409
    confirmed = h.client.post(CONFIRM, json=eligibility())
    assert confirmed.json() == {'age_band': '13-15', 'teen_restricted': True}
    assert 'set-cookie' not in confirmed.headers
    assert h.client.post(CONFIRM, json=eligibility('2000-01-01')).status_code == 409
    with h.sessions() as session:
        assert session.get(mobile_api.PolicyAcceptance, native_id).version == '2026-08-31'
        assert session.get(main.AccountAgeAttestation, native_id) is None
        assert age_policy.restricted_user_ids(session, [native_id, web_id]) == {web_id}

    monkeypatch.setattr(main.settings, 'teen_registration_enabled', False)
    monkeypatch.setattr(main.settings, 'age_gate_enabled', False)
    assert h.client.get('/api/me').json()['teen_restricted'] is True
    with h.sessions() as session:
        assert age_policy.restricted_user_ids(session, [native_id, web_id]) == {web_id}


def test_authenticated_ad_permission_requires_adult_band_and_provider_switch(h, monkeypatch):
    monkeypatch.setattr(main.settings, 'environment', 'production')
    monkeypatch.setattr(main.settings, 'admob_ios_serving', True)
    teen = h.client.post(NATIVE, json={**identity('teen@example.com'), **eligibility()})
    adult = h.client.post(NATIVE, json={**identity('adult@example.com'), **eligibility('2008-12-11')})
    assert teen.status_code == adult.status_code == 201
    result = h.client.get('/api/mobile/ads/ios', headers=own_headers(teen))
    # The route may be denied by the general teen allowlist before evaluating ads.
    assert result.status_code == 403 or result.json() == {'enabled': False}
    assert h.client.get('/api/mobile/ads/ios', headers=own_headers(adult)).json() == {'enabled': True}
    monkeypatch.setattr(main.settings, 'teen_registration_enabled', False)
    monkeypatch.setattr(main.settings, 'age_gate_enabled', False)
    assert h.client.post(WEB, json=identity('unknown@example.com')).status_code == 201
    assert h.client.get('/api/mobile/ads/ios').json() == {'enabled': False}
    monkeypatch.setattr(main.settings, 'admob_ios_serving', False)
    assert h.client.get('/api/mobile/ads/ios', headers=own_headers(adult)).json() == {'enabled': False}


def test_teen_signup_cannot_be_enabled_without_age_gate():
    with pytest.raises(ValidationError, match='Teen registration requires the age gate'):
        main.Settings(_env_file=None, age_gate_enabled=False, teen_registration_enabled=True)


def test_privacy_write_rechecks_restriction_after_locking_account(h, monkeypatch):
    import creator

    monkeypatch.setattr(main.settings, 'teen_registration_enabled', False)
    monkeypatch.setattr(main.settings, 'age_gate_enabled', False)
    assert h.client.post(WEB, json=identity()).status_code == 201
    owner_id = h.client.get('/api/me').json()['id']
    lock_preferences = creator._locked_preferences

    def lock_with_new_receipt(session, user):
        prefs = lock_preferences(session, user)
        # Simulate a teen attestation becoming visible as the account lock is acquired.
        age_policy.add_attestation(session, user, '16-17')
        session.flush()
        return prefs

    monkeypatch.setattr(creator, '_locked_preferences', lock_with_new_receipt)
    response = h.client.post('/api/account/privacy', json={
        'profile_visibility': 'public', 'discoverable': True,
        'personalized_feeds': True, 'marketing_emails': True,
    })
    assert response.status_code == 409


@pytest.mark.parametrize('path', [WEB, NATIVE])
def test_registering_under_the_notice_records_terms_without_an_age(h, path):
    notice = {'eligibility_contract': 'registration-notice-v1', 'policy_version': '2026-12-12'}
    for invalid in ({'date_of_birth': '2000-01-01'}, {'adult_confirmed': True}, {'policy_version': '2026-08-31'}):
        assert h.client.post(path, json={**identity(), **notice, **invalid}).status_code == 422
    response = h.client.post(path, json={**identity(), **notice})
    assert response.status_code == 201, response.text
    me = h.client.get('/api/me', headers=own_headers(response)).json()
    assert me['age_band'] == 'unknown' and me['teen_restricted'] is False
    with h.sessions() as session:
        receipt = session.get(mobile_api.PolicyAcceptance, me['id'])
        assert receipt.version == notice['policy_version'] and receipt.accepted_at
        assert session.get(main.AccountAgeAttestation, me['id']) is None
    assert h.client.get('/api/mobile/ads/ios', headers=own_headers(response)).json() == {'enabled': False}


def test_migrations_reach_single_head_with_only_minimal_age_receipt_columns():
    engine = create_engine('sqlite://')
    try:
        for _ in range(2):
            upgrade_database(engine)
            ensure_schema_ready(engine)
        schema = inspect(engine)
        assert {column['name'] for column in schema.get_columns('account_age_attestations')} == {
            'owner_id', 'age_band', 'eligibility_contract', 'policy_version', 'attested_at',
        }
        assert schema.get_foreign_keys('account_age_attestations')[0]['options']['ondelete'] == 'CASCADE'
    finally:
        engine.dispose()


def test_existing_database_upgrade_preserves_legacy_receipt_and_does_not_create_new_receipts():
    engine = create_engine('sqlite://')
    try:
        with engine.begin() as connection:
            config = migration_config()
            config.attributes['connection'] = connection
            command.upgrade(config, '20261210_0025')
            # The initial migration uses today's metadata. Remove the new empty table
            # to simulate a provider DB originally created before this release.
            main.AccountAgeAttestation.__table__.drop(connection)
            connection.execute(main.User.__table__.insert().values(
                id=1, name='Legacy fixture', email='legacy-migration@example.com', password_hash='unused'))
            connection.execute(mobile_api.PolicyAcceptance.__table__.insert().values(
                owner_id=1, version='2026-08-31'))
        upgrade_database(engine)
        ensure_schema_ready(engine)
        with engine.connect() as connection:
            assert connection.scalar(select(mobile_api.PolicyAcceptance.version)) == '2026-08-31'
            assert connection.scalar(select(func.count()).select_from(main.AccountAgeAttestation)) == 0
    finally:
        engine.dispose()
