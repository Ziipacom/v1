"""Integration tests use a dedicated Redis DB and rollback-only PostgreSQL transaction."""
import os
import uuid
os.environ.setdefault('REDIS_URL', 'redis://127.0.0.1:56389/15')
import pytest
from fastapi.testclient import TestClient
from sqlalchemy.orm import Session
from sqlalchemy import text
from app import app, db, engine, Base, cache, passwords, User


def _namespaced_command(args, prefix):
    """Keep real Redis/Lua semantics while isolating every fixture's keys."""
    args = list(args)
    def word(value):
        return value.decode('ascii').upper() if isinstance(value, bytes) else str(value).upper()
    def key(value):
        return prefix.encode('ascii') + value if isinstance(value, bytes) else prefix + str(value)
    command = word(args[0])
    if command in {'GET', 'GETDEL', 'SET', 'SETEX', 'PSETEX', 'SADD', 'SREM', 'SMEMBERS', 'EXPIRE', 'PEXPIRE', 'TTL', 'PTTL', 'INCR', 'DECR'}:
        args[1] = key(args[1])
    elif command in {'DEL', 'UNLINK', 'EXISTS'}:
        args[1:] = [key(value) for value in args[1:]]
    elif command == 'EVAL':
        count = int(args[2])
        args[3:3 + count] = [key(value) for value in args[3:3 + count]]
    elif command == 'SCAN':
        # redis-py emits b'MATCH'; adding another MATCH would override the caller's
        # selective pattern and let cooldown cleanup remove this test's sessions.
        match = next((i for i in range(2, len(args)) if word(args[i]) == 'MATCH'), None)
        if match is None:
            args += ['MATCH', prefix + '*']
        else:
            args[match + 1] = key(args[match + 1])
    elif command == 'KEYS':
        args[1] = key(args[1])
    elif command not in {'PING', 'MULTI', 'EXEC', 'DISCARD'}:
        raise AssertionError('Add explicit test-key scoping before using this Redis command.')
    return args


@pytest.fixture
def client(monkeypatch):
    if engine.dialect.name == 'postgresql' and engine.url.host not in {'localhost', '127.0.0.1', '::1'}:
        pytest.skip('API integration fixtures require local PostgreSQL, never a hosted account database')
    redis_host = cache.connection_pool.connection_kwargs.get('host')
    if redis_host not in {'localhost', '127.0.0.1', '::1'}:
        pytest.skip('API integration fixtures require local Redis, never hosted sessions')
    prefix = 'ziipa_test_api_' + uuid.uuid4().hex + ':'
    execute, pipeline, scan = cache.execute_command, cache.pipeline, cache.scan_iter
    def scoped_execute(*args, **kwargs):
        return execute(*_namespaced_command(args, prefix), **kwargs)
    def scoped_pipeline(*args, **kwargs):
        pipe = pipeline(*args, **kwargs)
        queued = pipe.execute_command
        pipe.execute_command = lambda *values, **options: queued(*_namespaced_command(values, prefix), **options)
        return pipe
    def scoped_scan(*args, **kwargs):
        for key in scan(*args, **kwargs):
            assert isinstance(key, str) and key.startswith(prefix)
            yield key[len(prefix):]
    monkeypatch.setattr(cache, 'execute_command', scoped_execute)
    monkeypatch.setattr(cache, 'pipeline', scoped_pipeline)
    monkeypatch.setattr(cache, 'scan_iter', scoped_scan)
    with engine.connect() as connection:
        transaction = connection.begin()
        if connection.dialect.name == 'postgresql':
            schema = 'ziipa_test_api_' + uuid.uuid4().hex
            connection.execute(text(f'CREATE SCHEMA "{schema}"'))
            connection.execute(text(f'SET LOCAL search_path TO "{schema}"'))
            connection = connection.execution_options(schema_translate_map={None: schema})
        Base.metadata.create_all(connection)
        session = Session(bind=connection, join_transaction_mode='create_savepoint')
        def test_db():
            yield session
        app.dependency_overrides[db] = test_db
        try:
            with TestClient(app) as client:
                yield client
        finally:
            session.close()
            transaction.rollback()  # Includes only this fixture's schema and rows.
            app.dependency_overrides.clear()
            for key in cache.scan_iter('*'):
                cache.delete(key)  # SCAN/DELETE are confined to the random namespace.


def test_registration_session_logout(client):
    assert client.get('/api/me').status_code == 401
    data = {'name': 'Test Explorer', 'email': 'explorer@example.com', 'password': 'local-test-password-123'}
    result = client.post('/api/auth/register', json=data)
    assert result.status_code == 201
    assert 'HttpOnly' in result.headers['set-cookie']
    assert client.get('/api/me').json()['name'] == data['name']
    assert client.post('/api/auth/logout').status_code == 200
    assert client.get('/api/me').status_code == 401
    assert client.post('/api/auth/login', json={**data, 'password':'wrong'}).status_code == 401
    assert client.post('/api/auth/login', json=data).status_code == 200
    assert client.post('/api/auth/register', json=data).status_code == 409


def test_validation_waitlist_and_origin(client):
    assert client.post('/api/waitlist', json={'name':'Test','email':'bad'}).status_code == 422
    data = {'name':'Test', 'email':'waitlist@example.com'}
    assert client.post('/api/waitlist', json=data, headers={'Origin':'https://untrusted.example'}).status_code == 403
    assert client.post('/api/waitlist', json=data).status_code == 200
    assert client.post('/api/waitlist', json=data).status_code == 200
    assert client.post('/api/auth/register', json={**data, 'password':'short'}).status_code == 422


def test_rate_limit(client):
    for _ in range(15):
        assert client.post('/api/waitlist', json={'name':'Test','email':'rate@example.com'}).status_code == 200
    assert client.post('/api/waitlist', json={'name':'Test','email':'rate@example.com'}).status_code == 429


def test_health(client, monkeypatch):
    import render_services as rendering
    from app import settings
    monkeypatch.setattr(settings, 'environment', 'test')
    monkeypatch.setattr(rendering.config, 'enabled', False)
    monkeypatch.setattr(rendering, 'readiness', lambda: {'worker_ready': False, 'can_render': False})
    result = client.get('/api/health')
    assert result.status_code == 200
    assert result.json() == {'database':'connected','redis':'connected','media_storage':'local','email':'demo','environment':'test',
                             'renderer': {'enabled': False, 'worker_ready': False, 'can_render': False, 'can_remix': False}}


def register_creator(client, email='creator@example.com'):
    result = client.post('/api/auth/register', json={'name':'Creator Test','email':email,'password':'creator-test-pass-123'})
    assert result.status_code == 201


def test_selective_redis_cleanup_keeps_session_and_unrelated_keys(client):
    register_creator(client)
    cache.set('social_sync:fixture', 'cooldown')
    cache.set('unrelated-proof', 'retained')
    cooldown_keys = list(cache.scan_iter(b'social_sync:*', count=1))
    assert cooldown_keys == ['social_sync:fixture']
    for key in cooldown_keys:
        cache.delete(key)
    assert cache.get('social_sync:fixture') is None
    assert cache.get('unrelated-proof') == 'retained'
    assert client.get('/api/me').status_code == 200


def test_creator_drafts_feeds_and_filters(client):
    assert client.get('/api/creator/bootstrap').status_code == 401
    register_creator(client)
    result = client.post('/api/creator/items', json={'title':'My first film','category':'video','tags':['film']})
    assert result.status_code == 201
    item_id = result.json()['id']
    assert client.get('/api/creator/bootstrap').json()['drafts'][0]['id'] == item_id
    feed = client.post('/api/creator/feeds', json={'name':'Music people','category':'music','tag':'studio','shared':True})
    assert feed.status_code == 201
    state = client.get('/api/creator/bootstrap').json()
    assert len(state['feeds']) == 1
    assert len(state['community_feeds']) == 1
    settings = state['preferences']
    settings['muted_words'] = ['after hours']
    assert client.post('/api/creator/preferences', json=settings).status_code == 200
    assert not any('After hours' in i['title'] for i in client.get('/api/creator/bootstrap').json()['items'])
    assert client.post('/api/creator/items', json={'title':'Invalid trim','trim_start':10,'trim_end':5}).status_code == 422
    assert client.post('/api/creator/items', json={'title':'No video','visibility':'published'}).status_code == 422
    assert client.post('/api/creator/items', json={'title':'No mint','category':'nft','visibility':'published'}).status_code == 409


def test_media_and_draft_authorization(client, tmp_path, monkeypatch):
    import creator
    import base64
    monkeypatch.setattr(creator, 'MEDIA_ROOT', tmp_path)
    register_creator(client)
    assert client.post('/api/creator/media', content=b'<html>bad</html>', headers={'content-type':'image/png'}).status_code == 415
    assert not list(tmp_path.iterdir())
    png=base64.b64decode('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jE9sAAAAASUVORK5CYII=')
    upload=client.post('/api/creator/media', content=png, headers={'content-type':'image/png'})
    assert upload.status_code == 200
    media_id=upload.json()['id']
    data={'title':'Private artwork','category':'store','media_id':media_id,'price_cents':1250}
    draft=client.post('/api/creator/items',json=data).json()
    assert client.get(f'/api/creator/media/{media_id}', headers={'Range':'bytes=0-7'}).status_code == 206
    assert client.post(f"/api/creator/items/{draft['id']}/comments", json={'body':'Private note'}).status_code == 200
    client.cookies.clear()
    register_creator(client,'other-creator@example.com')
    assert client.get(f'/api/creator/media/{media_id}').status_code == 404
    assert client.get(f"/api/creator/items/{draft['id']}/comments").status_code == 404
    assert client.post(f"/api/creator/items/{draft['id']}",json=data).status_code == 404
    assert client.post('/api/creator/items',json={**data,'visibility':'published'}).status_code == 404
    assert not client.get('/api/creator/bootstrap').json()['drafts']
    client.cookies.clear()
    assert client.post('/api/auth/login',json={'email':'creator@example.com','password':'creator-test-pass-123'}).status_code == 200
    assert client.post(f"/api/creator/items/{draft['id']}",json={**data,'visibility':'published'}).status_code == 200
    client.cookies.clear()
    assert client.post('/api/auth/login',json={'email':'other-creator@example.com','password':'creator-test-pass-123'}).status_code == 200
    assert client.get(f'/api/creator/media/{media_id}').status_code == 200
    assert client.get(f"/api/creator/items/{draft['id']}/comments").status_code == 200


def test_creator_overlays_connections_and_distribution_status(client, tmp_path, monkeypatch):
    import creator
    import base64
    monkeypatch.setattr(creator, 'MEDIA_ROOT', tmp_path)
    register_creator(client, 'distribution@example.com')
    connections = client.get('/api/creator/connections').json()
    assert {c['provider'] for c in connections} == {'bluesky', 'facebook', 'instagram', 'tiktok', 'twitch', 'youtube'}
    assert all(c['status'] == 'disconnected' for c in connections)
    assert client.post('/api/creator/connections/tiktok', json={'action': 'connect'}).status_code == 409
    png = base64.b64decode('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jE9sAAAAASUVORK5CYII=')
    media = client.post('/api/creator/media', content=png, headers={'content-type': 'image/png'}).json()
    item = client.post('/api/creator/items', json={
        'title': 'Cross-network creation', 'category': 'video', 'media_id': media['id'],
        'visibility': 'published', 'distribution_targets': ['instagram', 'tiktok'],
        'overlays': [{'id': 'headline', 'text': 'Made in Ziipa', 'position': 'center', 'theme': 'purple'}],
    }).json()
    assert item['overlays'][0]['text'] == 'Made in Ziipa'
    result = client.post(f"/api/creator/items/{item['id']}/distribute", json={'providers': ['instagram', 'tiktok']})
    assert result.status_code == 200
    assert {job['status'] for job in result.json()} == {'connection_required'}
    state = client.get('/api/creator/bootstrap').json()
    assert len(state['connections']) == 6
    assert {job['provider'] for job in state['distributions']} == {'instagram', 'tiktok'}
    own_item = next(row for row in state['items'] if row['id'] == item['id'])
    assert {job['provider'] for job in own_item['distribution']} == {'instagram', 'tiktok'}
    assert client.post(f"/api/creator/items/{item['id']}/distribute", json={'providers': ['instagram', 'instagram']}).status_code == 422
    client.cookies.clear()
    register_creator(client, 'distribution-viewer@example.com')
    feed = client.get('/api/creator/bootstrap').json()['items']
    assert next(row for row in feed if row['id'] == item['id'])['distribution'] == []


def native_headers(client, email='native@example.com', name='Native Creator'):
    result = client.post('/api/mobile/auth/register', json={'name': name, 'email': email, 'password': 'native-password-123', 'accepted_policies': True, 'adult_confirmed': True, 'policy_version': '2026-08-31'})
    assert result.status_code == 201
    assert 'set-cookie' not in result.headers
    return {'Authorization': 'Bearer ' + result.json()['access_token']}


def test_native_sessions_are_scoped_revocable_and_expire(client):
    import hashlib
    assert client.post('/api/mobile/auth/register', json={'name': 'Native', 'email': 'native@example.com', 'password': 'native-password-123'}).status_code == 422
    headers = native_headers(client)
    token = headers['Authorization'].split()[1]
    assert client.get('/api/me').status_code == 401
    assert client.get('/api/me', headers=headers).json()['email'] == 'native@example.com'
    key = 'mobile_session:' + hashlib.sha256(token.encode()).hexdigest()
    assert 0 < cache.ttl(key) <= 604800
    # A bearer cannot be used as a web session cookie.
    client.cookies.set('ziipa_session', token)
    assert client.get('/api/me').status_code == 401
    assert client.post('/api/mobile/auth/logout', headers=headers).status_code == 200
    assert client.get('/api/me', headers=headers).status_code == 401
    login = client.post('/api/mobile/auth/login', json={'email': 'native@example.com', 'password': 'native-password-123'}).json()
    second = login['access_token']
    cache.delete('mobile_session:' + hashlib.sha256(second.encode()).hexdigest())
    assert client.get('/api/me', headers={'Authorization': f'Bearer {second}'}).status_code == 401
    # Malformed authorization must not fall back to a valid cookie.
    client.cookies.clear()
    client.post('/api/auth/login', json={'email': 'native@example.com', 'password': 'native-password-123'})
    assert client.get('/api/me', headers={'Authorization': 'Basic invalid'}).status_code == 401


def test_native_block_report_and_moderator_removal(client, tmp_path, monkeypatch):
    import creator
    from app import settings
    import base64
    monkeypatch.setattr(creator, 'MEDIA_ROOT', tmp_path)
    owner = native_headers(client)
    owner_id = client.get('/api/me', headers=owner).json()['id']
    png = base64.b64decode('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jE9sAAAAASUVORK5CYII=')
    upload = client.post('/api/creator/media', headers={**owner, 'content-type': 'image/png'}, content=png).json()
    payload = {'title': 'A shared artwork', 'category': 'video', 'media_id': upload['id'], 'visibility': 'published'}
    item = client.post('/api/creator/items', headers=owner, json=payload).json()
    viewer = native_headers(client, 'viewer@example.com', 'Viewer')
    viewer_id = client.get('/api/me', headers=viewer).json()['id']
    report = client.post('/api/safety/reports', headers=viewer, json={'item_id': item['id'], 'reason': 'spam', 'details': 'Review this post.'})
    assert report.status_code == 201
    assert client.get('/api/moderation/reports', headers=viewer).status_code == 403
    assert client.post('/api/safety/block', headers=viewer, json={'user_id': owner_id}).status_code == 200
    assert not any(i['id'] == item['id'] for i in client.get('/api/creator/bootstrap', headers=viewer).json()['items'])
    assert client.get(upload['url'], headers=viewer).status_code == 404
    assert client.post('/api/safety/block', headers=viewer, json={'user_id': owner_id, 'blocked': False}).status_code == 200
    assert client.get(upload['url'], headers=viewer).status_code == 200
    # Reverse blocks hide the post itself, including its comment endpoint.
    assert client.post('/api/safety/block', headers=owner, json={'user_id': viewer_id}).status_code == 200
    assert not any(i['id'] == item['id'] for i in client.get('/api/creator/bootstrap', headers=viewer).json()['items'])
    assert client.post(f"/api/creator/items/{item['id']}/comments", headers=viewer, json={'body': 'Cannot contact'}).status_code == 404
    assert client.get(f"/api/creator/profiles/{owner_id}", headers=viewer).status_code == 404
    mod = native_headers(client, 'moderator@example.com', 'Moderator')
    monkeypatch.setattr(settings, 'moderator_emails', 'moderator@example.com')
    # Email configuration no longer grants administrative authority.
    assert client.get('/api/moderation/reports', headers=mod).status_code == 403
    from admin_services import bootstrap_owner
    test_session = next(app.dependency_overrides[db]())
    mod_id = client.get('/api/me', headers=mod).json()['id']
    bootstrap_owner(test_session, user_id=mod_id, email='moderator@example.com',
                    reason='Explicit isolated test owner assignment', apply=True)
    test_session.commit()
    assert client.get('/api/moderation/reports', headers=mod).status_code == 410
    queue = client.get('/api/admin/reports', headers=mod).json()['items']
    assert queue[0]['item_id'] == item['id']
    assert 'item' not in queue[0]
    assert client.post(f"/api/moderation/reports/{report.json()['id']}", headers=mod, json={'action': 'remove'}).status_code == 410
    assert client.patch(f"/api/admin/content/{item['id']}/visibility", headers=mod,
                        json={'hidden': True, 'expected_version': 0,
                              'reason': 'Reviewed reported spam in the isolated test.'}).status_code == 200
    assert client.get(upload['url'], headers=viewer).status_code == 404
    assert client.post(f"/api/creator/items/{item['id']}", headers=owner, json=payload).status_code == 403


def test_account_deletion_removes_media_and_invalidates_all_devices(client, tmp_path, monkeypatch):
    import creator
    import base64
    monkeypatch.setattr(creator, 'MEDIA_ROOT', tmp_path)
    headers = native_headers(client)
    token2 = client.post('/api/mobile/auth/login', json={'email': 'native@example.com', 'password': 'native-password-123'}).json()['access_token']
    png = base64.b64decode('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jE9sAAAAASUVORK5CYII=')
    media = client.post('/api/creator/media', content=png, headers={**headers, 'content-type': 'image/png'}).json()
    post = client.post('/api/creator/items', headers=headers, json={'title': 'Private file', 'media_id': media['id']}).json()
    client.post(f"/api/creator/items/{post['id']}/comments", headers=headers, json={'body': 'My comment'})
    client.post('/api/creator/feeds', headers=headers, json={'name': 'My feed'})
    assert client.post('/api/account/delete', headers=headers, json={'password': 'wrong', 'confirmation': 'DELETE'}).status_code == 401
    assert (tmp_path / media['id']).exists()
    result = client.post('/api/account/delete', headers=headers, json={'password': 'native-password-123', 'confirmation': 'DELETE'})
    assert result.status_code == 200
    assert result.json()['pending_media_cleanup'] is False
    assert not list(tmp_path.iterdir())
    assert client.get('/api/me', headers=headers).status_code == 401
    assert client.get('/api/me', headers={'Authorization': f'Bearer {token2}'}).status_code == 401
    assert client.post('/api/mobile/auth/login', json={'email': 'native@example.com', 'password': 'native-password-123'}).status_code == 401


def test_email_verification_recovery_privacy_and_export(client, monkeypatch):
    import re
    import account_services
    sent = []
    monkeypatch.setattr(account_services, 'send_email', lambda to, subject, text: sent.append((to, subject, text)))
    original = {'name': 'Privacy Test', 'email': 'privacy@example.com', 'password': 'privacy-password-123'}
    assert client.post('/api/auth/register', json=original).status_code == 201
    assert client.get('/api/me').json()['email_verified'] is False
    verify_token = re.search(r'token=([^\s]+)', sent[-1][2]).group(1)
    assert client.post('/api/auth/verify-email', json={'token': verify_token}).status_code == 200
    assert client.post('/api/auth/verify-email', json={'token': verify_token}).status_code == 400
    assert client.get('/api/me').json()['email_verified'] is True
    privacy = {'profile_visibility': 'members', 'discoverable': False,
               'personalized_feeds': False, 'marketing_emails': True}
    assert client.post('/api/account/privacy', json=privacy).json() == privacy
    assert client.get('/api/account/privacy').json() == privacy
    exported = client.get('/api/account/export').json()
    assert exported['account']['privacy'] == privacy
    assert exported['account']['email_verified'] is True

    native = client.post('/api/mobile/auth/login', json={'email': original['email'], 'password': original['password']}).json()['access_token']
    assert client.post('/api/auth/forgot-password', json={'email': original['email']}).status_code == 200
    reset_token = re.search(r'token=([^\s]+)', sent[-1][2]).group(1)
    replacement = 'replacement-password-456'
    assert client.post('/api/auth/reset-password', json={'token': reset_token, 'password': replacement}).status_code == 200
    assert client.get('/api/me').status_code == 401
    assert client.get('/api/me', headers={'Authorization': f'Bearer {native}'}).status_code == 401
    assert client.post('/api/auth/login', json={'email': original['email'], 'password': original['password']}).status_code == 401
    assert client.post('/api/auth/login', json={'email': original['email'], 'password': replacement}).status_code == 200
    assert client.post('/api/auth/forgot-password', json={'email': 'missing@example.com'}).json() == {'message': 'If an account exists, a password reset link has been sent.'}


def test_private_calendar_cookie_bearer_export_and_account_cleanup(client):
    from datetime import datetime, timedelta, timezone
    import uuid
    from sqlalchemy import select
    from calendar_services import CalendarEvent, CalendarOccurrence
    credentials = {'name': 'Calendar review', 'email': 'calendar-account@example.com',
                   'password': 'calendar-account-password-123'}
    assert client.post('/api/auth/register', json=credentials).status_code == 201
    starts = (datetime.now(timezone.utc) + timedelta(minutes=20)).replace(tzinfo=None, microsecond=0).isoformat()
    created = client.post('/api/os/calendar/events', json={'request_id': str(uuid.uuid4()),
        'title': 'Private stream preparation', 'kind': 'stream', 'timezone': 'UTC', 'starts_local': starts})
    assert created.status_code == 201, created.text
    event = created.json()
    native = client.post('/api/mobile/auth/login', json=credentials).json()['access_token']
    native_result = client.get('/api/os/calendar/events/' + event['id'],
                               headers={'Authorization': 'Bearer ' + native})
    assert native_result.status_code == 200 and native_result.json() == event
    exported = client.get('/api/account/export').json()
    assert any(row['id'] == event['id'] for row in exported['calendar']['events'])
    assert event['automatic_broadcast'] is False and event['automatic_campaign_delivery'] is False
    removed = client.post('/api/account/delete', json={'password': credentials['password'], 'confirmation': 'DELETE'})
    assert removed.status_code == 200, removed.text
    assert client.get('/api/os/calendar/events/' + event['id'],
                      headers={'Authorization': 'Bearer ' + native}).status_code == 401
    session = next(app.dependency_overrides[db]())
    assert session.scalar(select(CalendarEvent.id).where(CalendarEvent.id == event['id'])) is None
    assert session.scalar(select(CalendarOccurrence.id).where(CalendarOccurrence.event_id == event['id'])) is None


def test_production_registration_requires_verification_before_session(client, monkeypatch):
    import re
    import account_services
    from app import settings
    sent = []
    monkeypatch.setattr(settings, 'require_email_verification', True)
    monkeypatch.setattr(account_services, 'send_email', lambda to, subject, text: sent.append(text))
    data = {'name': 'Verify First', 'email': 'verify-first@example.com', 'password': 'verify-first-password-123'}
    result = client.post('/api/auth/register', json=data)
    assert result.status_code == 201 and result.json()['verification_required'] is True
    assert 'ziipa_session' not in result.cookies
    assert client.get('/api/me').status_code == 401
    assert client.post('/api/auth/login', json={'email': data['email'], 'password': data['password']}).status_code == 403
    token = re.search(r'token=([^\s]+)', sent[-1]).group(1)
    assert client.post('/api/auth/verify-email', json={'token': token}).status_code == 200
    assert client.post('/api/auth/login', json={'email': data['email'], 'password': data['password']}).status_code == 200


def test_r2_upload_reservation_validates_object_before_recording(client, monkeypatch):
    import base64
    import creator
    from storage_services import VerifiedUpload
    png = base64.b64decode('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jE9sAAAAASUVORK5CYII=')

    class FakeStorage:
        deleted = []
        def presign_put(self, owner_id, media_id, content_type, size):
            return {'url': 'https://r2.invalid/signed', 'method': 'PUT', 'headers': {'Content-Type': content_type}}
        def inspect(self, owner_id, media_id):
            return VerifiedUpload(len(png), 'image/png', png[:32], '"test-etag"')
        def promote(self, owner_id, media_id, verified):
            pass
        def delete_pending(self, owner_id, media_id):
            self.deleted.append((owner_id, media_id))
        def delete(self, owner_id, media_id):
            self.deleted.append((owner_id, media_id))

    fake = FakeStorage()
    monkeypatch.setattr(creator.settings, 'media_storage_backend', 'r2')
    monkeypatch.setattr(creator, 'storage', lambda: fake)
    register_creator(client, 'r2@example.com')
    reservation = client.post('/api/creator/media/presign', json={'filename': 'pixel.png', 'content_type': 'image/png', 'size': len(png)})
    assert reservation.status_code == 200
    body = reservation.json()
    assert body['mode'] == 'direct' and body['method'] == 'PUT'
    complete = client.post(f"/api/creator/media/{body['id']}/complete", json={})
    assert complete.status_code == 200
    assert complete.json()['content_type'] == 'image/png'
    assert client.post(f"/api/creator/media/{body['id']}/complete", json={}).status_code == 404


def test_postgresql_media_admission_waits_for_brief_contention():
    """Read-only local database locks; never touch account rows or external hosts."""
    from concurrent.futures import ThreadPoolExecutor, TimeoutError
    import threading
    from sqlalchemy import text
    from media_quota import PROJECT_LOCK, lock_admission
    if engine.url.get_backend_name() != 'postgresql' or engine.url.host not in {'127.0.0.1', 'localhost', '::1'}:
        pytest.skip('Only the local PostgreSQL integration database may be used')
    started = threading.Event()
    def contender():
        with Session(engine) as session:
            started.set()
            result = lock_admission(session, -2147483648, nowait=False, missing_ok=True)
            timeout = session.scalar(text('SHOW lock_timeout'))
            return result, timeout
    with engine.connect() as connection, ThreadPoolExecutor(max_workers=1) as pool:
        transaction = connection.begin()
        connection.execute(text("SET LOCAL lock_timeout = '5s'"))
        connection.execute(text('SELECT pg_advisory_xact_lock(:key)'), {'key': PROJECT_LOCK})
        try:
            future = pool.submit(contender)
            assert started.wait(timeout=2)
            with pytest.raises(TimeoutError):
                future.result(timeout=0.15)
        finally:
            transaction.rollback()
        result, timeout = future.result(timeout=3)
        assert result is None and timeout == '30s'


def test_private_profile_is_removed_from_discovery_and_media_access(client, tmp_path, monkeypatch):
    import base64
    import creator
    monkeypatch.setattr(creator, 'MEDIA_ROOT', tmp_path)
    register_creator(client, 'private-owner@example.com')
    png = base64.b64decode('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jE9sAAAAASUVORK5CYII=')
    media = client.post('/api/creator/media', content=png, headers={'content-type': 'image/png'}).json()
    item = client.post('/api/creator/items', json={'title': 'Private profile post', 'media_id': media['id'], 'visibility': 'published'}).json()
    controls = client.get('/api/account/privacy').json()
    controls['profile_visibility'] = 'private'
    assert client.post('/api/account/privacy', json=controls).status_code == 200
    client.cookies.clear()
    register_creator(client, 'privacy-viewer@example.com')
    assert not any(row['id'] == item['id'] for row in client.get('/api/creator/bootstrap').json()['items'])
    assert client.get(f"/api/creator/media/{media['id']}").status_code == 404
