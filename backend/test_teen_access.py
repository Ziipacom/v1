"""Exercise the actual authenticated routers with an isolated in-memory database."""
from datetime import datetime, timezone
import hashlib
from types import SimpleNamespace
from uuid import uuid4

from fastapi import HTTPException
from fastapi.testclient import TestClient
import pytest
from sqlalchemy import create_engine
from sqlalchemy.orm import sessionmaker
from sqlalchemy.pool import StaticPool

import age_policy
import app
import creator
import inbox_api
from account_services import AccountState
from public_gallery import PublicGallery, PublicGallerySlug
from profile_follows import CreatorFollow
from live_api import LiveStream, public_action_owner
from social_publishing import _enforce_actor
from storage_services import LocalStorage


@pytest.fixture
def suite(monkeypatch):
    engine = create_engine('sqlite://', poolclass=StaticPool, connect_args={'check_same_thread': False})
    app.Base.metadata.create_all(engine)
    factory = sessionmaker(engine, expire_on_commit=False)
    tokens = {}
    people = {}
    with factory() as session:
        for label, band in [('Adult', '18+'), ('Younger teen', '13-15'), ('Older teen', '16-17'),
                            ('Unknown youth', None), ('Another adult', '18+')]:
            user = app.User(name=label, email=label.lower().replace(' ', '-') + '@example.test', password_hash='unused')
            session.add(user)
            session.flush()
            if band:
                age_policy.add_attestation(session, user, band)
            tokens['mobile_session:' + hashlib.sha256(label.encode()).hexdigest()] = str(user.id)
            tokens['session:' + hashlib.sha256(label.encode()).hexdigest()] = str(user.id)
            people[label] = user.id
        session.commit()

    def db_override():
        with factory() as session:
            yield session

    monkeypatch.setattr(app.settings, 'age_gate_enabled', True)
    monkeypatch.setattr(app.settings, 'enable_demo_catalog', False)
    monkeypatch.setattr(app.cache, 'get', tokens.get)
    monkeypatch.setattr('social_api.providers_for', lambda *args: [])
    monkeypatch.setattr('media_workflows.notify_workflows', lambda *args: None)
    monkeypatch.setattr(creator, '_profile_image_bytes', lambda media: b'owned-image')
    monkeypatch.setattr(creator, 'storage', lambda: SimpleNamespace(
        read_url=lambda owner, media: f'https://storage.example.test/{owner}/{media}'))
    monkeypatch.setitem(app.app.dependency_overrides, app.db, db_override)
    monkeypatch.setitem(app.app.dependency_overrides, app.guard, lambda: None)
    client = TestClient(app.app, base_url='https://api.ziipa.com', follow_redirects=False)
    try:
        yield SimpleNamespace(client=client, people=people, factory=factory)
    finally:
        client.close()
        engine.dispose()


def auth(label):
    return {'Authorization': f'Bearer {label}'}


def legacy_item(session, owner_id, title):
    media = creator.CreatorMedia(id=str(uuid4()), owner_id=owner_id, content_type='image/png', size=128)
    session.add(media)
    item = creator.CreatorItem(owner_id=owner_id, visibility='published', data=creator.ItemInput(
        title=title, media_id=media.id, visibility='published').model_dump(mode='json'))
    session.add(item)
    session.flush()
    return item.id, media.id


@pytest.mark.parametrize('label', ['Younger teen', 'Older teen', 'Unknown youth'])
def test_restricted_sessions_deny_unreviewed_public_features_by_default(suite, label):
    headers = auth(label)
    client = suite.client
    identifier = str(uuid4())
    requests = [
        ('GET', '/api/inbox/people?q=adult'), ('GET', '/api/inbox/conversations'),
        ('GET', '/api/creator/profile/collections'), ('GET', '/api/creator/profile/followers'),
        ('GET', f'/api/creator/items/{identifier}/comments'), ('GET', '/api/live/public'),
        ('GET', '/api/live/config'), ('GET', '/api/store/listings'), ('GET', '/api/web3/config'),
        ('GET', '/api/services/catalog'), ('GET', '/api/mobile/ads/android'),
        ('GET', '/api/public/galleries/missing'), ('GET', '/api/notifications/activity'),
        ('POST', '/api/editor/title/suggest'), ('POST', '/api/live/streams'),
        ('POST', f'/api/creator/items/{identifier}/distribute'),
        ('POST', f'/api/creator/profiles/{suite.people["Adult"]}/follow'),
        ('POST', '/api/creator/profile/privacy'), ('POST', '/api/web3/challenge'),
        ('POST', '/api/publishing/oauth/youtube/start'),
    ]
    for method, path in requests:
        assert client.request(method, path, headers=headers, json={} if method == 'POST' else None).status_code == 403, path
    assert client.get('/api/creator/%70rofile', headers=headers).status_code == 403
    assert client.get('/api/me', headers=headers).json()['teen_restricted'] is True
    assert client.get('/api/creator/bootstrap', headers=headers).json()['items'] == []
    # Verify cookies are bounded to the identical policy.
    client.cookies.set('ziipa_session', label)
    assert client.get('/api/public/galleries/missing').status_code == 403
    client.cookies.clear()


def test_private_library_accepts_owned_drafts_and_never_exposes_other_media(suite):
    client, teen, adult = suite.client, suite.people['Younger teen'], suite.people['Adult']
    with suite.factory() as session:
        own, own_media = legacy_item(session, teen, 'Previously public but now private')
        outside, outside_media = legacy_item(session, adult, 'Public adult post')
        session.add(creator.CreatorPreferences(owner_id=teen, data={
            'saved': [outside], 'show_demos': True, 'profile': {'avatar_media_id': own_media}}))
        session.commit()

    headers = auth('Younger teen')
    response = client.get('/api/creator/bootstrap', headers=headers)
    state = response.json()
    assert response.headers['cache-control'] == 'private, no-store'
    assert [draft['id'] for draft in state['drafts']] == [own]
    assert state['drafts'][0]['visibility'] == 'draft'
    assert all(state[key] == [] for key in ('items', 'feeds', 'community_feeds', 'connections', 'distributions'))
    assert state['preferences']['saved'] == []
    assert client.get(f'/api/creator/items/{own}', headers=headers).json()['visibility'] == 'draft'
    assert client.get(f'/api/creator/media/{own_media}', headers=headers).status_code == 307
    assert client.get(f'/api/creator/profile-images/{own_media}', headers=headers).content == b'owned-image'
    for path in (f'/api/creator/items/{outside}', f'/api/creator/media/{outside_media}',
                 f'/api/creator/profile-images/{outside_media}'):
        assert client.get(path, headers=headers).status_code == 404
    draft = {'title': 'Owned draft', 'media_id': own_media}
    assert client.post('/api/creator/items', headers=headers, json=draft).status_code == 201
    for patch in ({'visibility': 'published'}, {'distribution_targets': ['youtube']}, {'remix_of': outside}, {'price_cents': 10}):
        assert client.post(f'/api/creator/items/{own}', headers=headers, json={**draft, **patch}).status_code == 403
    assert client.post('/api/creator/items', headers=headers, json={**draft, 'media_id': outside_media}).status_code == 404
    assert client.post(f'/api/creator/items/{own}', headers=headers, json={'title': 'Editable legacy draft'}).status_code == 200
    with suite.factory() as session:
        assert session.get(creator.CreatorItem, own).visibility == 'draft'
    assert client.delete(f'/api/creator/items/{outside}', headers=headers).status_code == 404
    assert client.delete(f'/api/creator/items/{own}', headers=headers).status_code == 200


def test_legacy_teen_public_content_and_people_are_removed_from_other_views(suite, monkeypatch):
    adult, teen = suite.people['Adult'], suite.people['Older teen']
    with suite.factory() as session:
        mine, _ = legacy_item(session, adult, 'Adult published creation')
        teen_post, teen_media = legacy_item(session, teen, 'Older teen video')
        session.add_all((
            PublicGallerySlug(slug='older-teen-gallery', owner_id=teen),
            PublicGallery(owner_id=teen, slug='older-teen-gallery', enabled=True),
            CreatorFollow(follower_id=adult, creator_id=teen, status='accepted'),
            inbox_api.InboxMessage(sender_id=teen, recipient_id=adult, request_id=str(uuid4()),
                                   body='Historical private DM', created_at=datetime.now(timezone.utc)),
        ))
        session.flush()
        session.get(AccountState, teen).privacy = {'profile_visibility': 'public', 'discoverable': True}
        stream = LiveStream(owner_id=teen, request_id=str(uuid4()), title='Historical stream', status='live',
                            publish_enabled=True, checked_at=datetime.now(timezone.utc))
        session.add(stream)
        session.commit()
        stream_id = stream.id

    client, headers = suite.client, auth('Adult')
    monkeypatch.setattr('live_api.livepeer_studio_retired', lambda: False)
    assert [item['id'] for item in client.get('/api/creator/bootstrap', headers=headers).json()['items']] == [mine]
    for path in (f'/api/creator/profiles/{teen}', f'/api/creator/items/{teen_post}',
                 f'/api/creator/media/{teen_media}', f'/api/inbox/conversations/{teen}',
                 f'/api/live/public/{stream_id}'):
        assert client.get(path, headers=headers).status_code == 404
    assert client.get('/api/public/galleries/older-teen-gallery').status_code == 404
    assert client.get('/api/inbox/people?q=Older', headers=headers).json() == []
    assert client.get('/api/inbox/conversations', headers=headers).json() == []
    assert client.post(f'/api/creator/profiles/{teen}/follow', headers=headers, json={'revision': 1}).status_code == 404


def test_protections_allow_staff_feedback_privacy_and_scoped_cleanup(suite):
    client, headers = suite.client, auth('Younger teen')
    forced = {'profile_visibility': 'private', 'discoverable': False,
              'personalized_feeds': False, 'marketing_emails': False}
    assert client.get('/api/account/privacy', headers=headers).json() == forced
    assert client.post('/api/account/privacy', headers=headers, json={'profile_visibility': 'public',
                       'discoverable': True, 'marketing_emails': True}).json() == forced
    feedback = client.post('/api/inbox/feedback', headers=headers, json={
        'kind': 'comment', 'body': 'Please review my safety concern.', 'request_id': str(uuid4()),
    })
    assert feedback.status_code == 201
    assert client.get('/api/inbox/feedback', headers=headers).json()['items'][0]['id'] == feedback.json()['id']
    assert client.post('/api/safety/block', headers=headers, json={
        'user_id': suite.people['Adult'], 'blocked': True,
    }).status_code == 200
    assert client.get('/api/account/export', headers=headers).status_code == 200
    assert client.post('/api/account/delete', headers=headers, json={}).status_code == 422
    assert client.post('/api/social/youtube/disconnect', headers=headers, json={}).status_code == 200
    assert client.post(f'/api/live/streams/{uuid4()}/end', headers=headers, json={}).status_code == 404
    with suite.factory() as session:
        for operation in (_enforce_actor, public_action_owner):
            with pytest.raises(HTTPException) as error:
                operation(session, suite.people['Younger teen'])
            assert error.value.status_code == 403


def test_restricted_creator_can_upload_and_reopen_own_media(suite, monkeypatch, tmp_path):
    client, headers = suite.client, auth('Older teen')
    monkeypatch.setattr(app.settings, 'media_storage_backend', 'local')
    monkeypatch.setattr(creator, 'MEDIA_ROOT', tmp_path / 'private-media')
    monkeypatch.setattr(creator, 'storage', LocalStorage)
    data = b'\x89PNG\r\n\x1a\n' + b'synthetic test'
    response = client.post('/api/creator/media', headers={**headers, 'Content-Type': 'image/png'}, content=data)
    assert response.status_code == 200
    media_id = response.json()['id']
    assert client.get(f'/api/creator/media/{media_id}', headers=headers).content == data
    assert client.get(f'/api/creator/media/{media_id}', headers=auth('Younger teen')).status_code == 404
    assert client.get(f'/api/creator/media/{media_id}', headers=auth('Adult')).status_code == 404


def test_restricted_account_can_delete_age_receipt_and_revoke_sessions(suite, monkeypatch):
    user_id = suite.people['Younger teen']
    password = 'Synthetic-private-reviewer-password'
    auth_key = 'mobile_session:' + hashlib.sha256(b'Younger teen').hexdigest()
    cache_values = {auth_key: str(user_id)}
    monkeypatch.setattr(app.cache, 'get', cache_values.get)
    monkeypatch.setattr(app.cache, 'smembers',
                        lambda key: {auth_key} if key == f'user_sessions:{user_id}' else set())
    monkeypatch.setattr(app.cache, 'delete', lambda *keys: sum(cache_values.pop(key, None) is not None for key in keys))
    monkeypatch.setattr(app.settings, 'media_storage_backend', 'local')
    with suite.factory() as session:
        session.get(app.User, user_id).password_hash = app.passwords.hash(password)
        session.commit()
    response = suite.client.post('/api/account/delete', headers=auth('Younger teen'),
                                 json={'password': password, 'confirmation': 'DELETE'})
    assert response.status_code == 200, response.text
    assert auth_key not in cache_values
    assert suite.client.get('/api/me', headers=auth('Younger teen')).status_code == 401
    with suite.factory() as session:
        assert session.get(app.User, user_id) is None
        assert session.get(app.AccountAgeAttestation, user_id) is None
        assert session.get(app.User, suite.people['Adult']) is not None
