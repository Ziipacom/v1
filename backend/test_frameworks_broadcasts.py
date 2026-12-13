"""The FrameWorks route uses only mocked provider traffic and isolated SQLite."""
import asyncio
from datetime import date
import json
import uuid

import httpx
import pytest
from sqlalchemy.orm import Session

import frameworks_broadcasts as adapter
from age_policy import (ELIGIBILITY_CONTRACT, ELIGIBILITY_POLICY_VERSION,
                        EligibilityInput, add_attestation, confirm_age)
from test_frameworks_live_probe import _status
from test_live import AUTH, OTHER, create, harness, live, main, start


INGEST_HOST = 'ingest.frameworks.network'
PLAYBACK_HOST = 'edge.frameworks.network'
STREAM_KEY = 'fixture-whip-stream-key'
PLAYBACK_ID = 'fixture-playback'
WHIP = f'https://{INGEST_HOST}/webrtc/{STREAM_KEY}'
PLAYBACK_URL = f'https://{PLAYBACK_HOST}/hls/{PLAYBACK_ID}/index.m3u8'


@pytest.fixture
def provider(monkeypatch, harness):
    env = {'ENABLED': '1', 'TENANT_ID': 'tenant-1', 'API_TOKEN': 'local-frameworks-test-token',
           'OFFICIAL_CLUSTER_ID': 'free-cluster', 'INGEST_HOST': INGEST_HOST, 'PLAYBACK_HOST': PLAYBACK_HOST}
    for name, value in env.items():
        monkeypatch.setenv(adapter.ENV_PREFIX + name, value)
    with Session(harness.engine) as db:
        for user_id in (1, 2):
            add_attestation(db, db.get(main.User, user_id), '18+')
        db.commit()
    fixture = {'stream': None, 'calls': [], 'paid': False, 'ingest_host': INGEST_HOST,
               'pending': False, 'edge_status': 410, 'hooks': {}}

    def respond(request):
        if str(request.url) == PLAYBACK_URL:
            assert request.method == 'GET' and request.headers.get('authorization') is None
            assert request.headers.get('cookie') is None
            fixture['calls'].append('edge-probe')
            return httpx.Response(fixture['edge_status'])
        assert str(request.url) == 'https://bridge.frameworks.network/graphql'
        assert request.headers['authorization'] == 'Bearer ' + env['API_TOKEN']
        assert request.headers.get('cookie') is None
        query = json.loads(request.content)
        operation = query['query'].split()[1].split('(')[0]
        fixture['calls'].append(operation)
        raw = fixture['stream']
        if operation == 'ZiipaFreeStatus':
            data = _status()
            if fixture['paid']:
                data['automaticTopup']['enabled'] = True
        elif operation == 'ZiipaSyntheticCreate':
            assert raw is None
            settings = query['variables']['input']
            assert settings['record'] is False and settings['ingestMode'] == 'PUSH'
            raw_id = str(uuid.uuid4())
            raw = {'__typename': 'Stream', 'name': settings['name'], 'id': 'relay:' + raw_id,
                   'streamId': raw_id, 'record': False, 'ingestMode': 'PUSH',
                   'streamKey': STREAM_KEY, 'playbackId': PLAYBACK_ID, 'playbackPolicy': None,
                   'ingest': {'isLive': False}, 'recordings': {'totalCount': 0}, 'pushTargets': []}
            fixture['stream'] = raw
            data = {'createStream': raw}
        elif operation in ('ZiipaSyntheticStream', 'ZiipaSyntheticIdentity'):
            if raw is not None:
                assert query['variables'] == {'id': raw['id']}
            data = {'stream': raw}
        elif operation == 'ZiipaSyntheticIngest':
            assert query['variables'] == {'key': STREAM_KEY}
            data = {'resolveIngestEndpoint': {'primary': {'clusterId': 'free-cluster',
                    'whipUrl': f"https://{fixture['ingest_host']}/webrtc/{STREAM_KEY}"},
                    'metadata': {'tenantId': 'tenant-1', 'streamId': raw['streamId'], 'recordingEnabled': False}}}
        elif operation == 'ZiipaSyntheticViewer':
            assert query['variables'] == {'id': PLAYBACK_ID}
            protocol = 'WHEP' if 'protocol: WHEP' in query['query'] else 'HLS'
            url = fixture.get(protocol, PLAYBACK_URL if protocol == 'HLS' else f'https://{PLAYBACK_HOST}/whep/{PLAYBACK_ID}')
            data = {'resolveViewerEndpoint': {'primary': {'protocol': protocol, 'url': url},
                    'metadata': {'contentId': PLAYBACK_ID, 'isLive': raw['ingest']['isLive']}}}
        elif operation == 'ZiipaSyntheticDelete':
            assert query['variables'] == {'id': raw['id']}
            fixture['stream'] = None
            data = {'deleteStream': {'__typename': 'DeleteSuccess', 'success': True, 'deletedId': raw['id'],
                    'pending': fixture['pending']}}
        else:
            pytest.fail(f'Unrecognized provider operation {operation}')
        hook = fixture['hooks'].pop(operation, None)
        if hook:
            hook()
        return httpx.Response(200, json={'data': data})

    monkeypatch.setattr(adapter, 'transport', lambda: httpx.Client(transport=httpx.MockTransport(respond)))
    return fixture


def test_frameworks_lifecycle_hides_keys_and_requires_verified_live_media(harness, provider):
    client = harness.client
    config = client.get('/api/live/config').json()
    assert config['provider'] == adapter.PROVIDER
    assert not config['recording_supported'] and not config['external_encoder_supported']
    with_recording = client.post('/api/live/streams', headers=AUTH, json={
        'request_id': str(uuid.uuid4()), 'title': 'Never records', 'record': True})
    assert with_recording.status_code == 409
    row = create(harness)
    route = '/api/live/streams/' + row['id']
    assert row['status'] == 'prepared' and provider['calls'] == []
    assert client.post(route + '/ingest', headers=AUTH).status_code == 409
    assert client.post(route + '/start', headers=OTHER, json={'confirm_public': True}).status_code == 404
    assert client.post(route + '/start', headers=AUTH, json={'confirm_public': False}).status_code == 422
    assert provider['calls'] == []
    for _ in range(2):
        result = start(harness, row)
        assert result['status'] == 'awaiting_media' and result['playback_url'] is None
    assert provider['calls'].count('ZiipaSyntheticCreate') == 1
    assert client.get('/api/live/public').json() == []
    ingest = client.post(route + '/ingest', headers=AUTH)
    assert ingest.status_code == 200 and ingest.json()['whip_url'] == WHIP
    assert ingest.json()['rtmp_server'] is None
    assert client.post(route + '/ingest', headers=OTHER).status_code == 404
    assert client.get(route, headers=AUTH).json()['live'] is False
    provider['stream']['ingest']['isLive'] = True
    visible = client.get('/api/live/public/' + row['id'])
    assert visible.status_code == 200
    assert visible.json()['playback_url'] == PLAYBACK_URL and visible.json()['live'] is True
    assert STREAM_KEY not in visible.text and provider['stream']['streamId'] not in visible.text
    assert visible.json()['whep_url'] == f'https://{PLAYBACK_HOST}/whep/{PLAYBACK_ID}'
    assert len(client.get('/api/live/public').json()) == 1
    provider['edge_status'] = 200
    blocked_stop = client.post(route + '/end', headers=AUTH)
    assert blocked_stop.status_code == 502 and provider['stream'] is None
    assert client.get('/api/live/public').json() == []
    with Session(harness.engine) as db:
        saved = db.get(live.LiveStream, row['id'])
        assert saved.status == 'ending' and saved.playback_url == PLAYBACK_URL
    provider['edge_status'] = 410
    end = client.post(route + '/end', headers=AUTH)
    assert end.status_code == 200 and end.json()['status'] == 'ended'
    assert provider['stream'] is None and client.get('/api/live/public').json() == []
    assert client.post(route + '/ingest', headers=AUTH).status_code == 409


def test_frameworks_blocks_paid_plans_wrong_routes_relays_and_unconfirmed_stop(harness, provider, monkeypatch):
    client = harness.client
    row = create(harness)
    route = '/api/live/streams/' + row['id']
    provider['paid'] = True
    assert client.post(route + '/start', headers=AUTH, json={'confirm_public': True}).status_code == 502
    assert provider['calls'] == ['ZiipaFreeStatus']
    provider['paid'] = False
    start(harness, row)
    provider['ingest_host'] = 'different.frameworks.network'
    assert client.post(route + '/ingest', headers=AUTH).status_code == 502
    provider['ingest_host'] = INGEST_HOST
    provider['stream']['pushTargets'] = [{'__typename': 'PushTarget'}]
    assert client.post(route + '/ingest', headers=AUTH).status_code == 502
    assert client.post(route + '/end', headers=AUTH).status_code == 502
    assert provider['stream'] is not None
    provider['stream']['pushTargets'] = []
    provider['pending'] = True
    monkeypatch.setenv(adapter.ENV_PREFIX + 'ENABLED', '0')
    assert client.post(route + '/end', headers=AUTH).status_code == 502
    with Session(harness.engine) as db:
        saved = db.get(live.LiveStream, row['id'])
        assert saved.status == 'ending' and saved.publish_enabled is False
    end = client.post(route + '/end', headers=AUTH)
    assert end.status_code == 200 and end.json()['status'] == 'ended'
    assert provider['stream'] is None


@pytest.mark.parametrize('action', ['privacy', 'account-delete', 'suspension', 'teen-attestation'])
def test_frameworks_revocation_checks_the_former_hls_url_before_app_state_changes(harness, provider, monkeypatch, action):
    from admin_api import router as admin_router
    from admin_services import AdminOwner, AdminUserState
    from account_services import AccountState

    client = harness.client
    row = create(harness)
    start(harness, row)
    provider['stream']['ingest']['isLive'] = True
    assert client.get('/api/live/public/' + row['id']).json()['live'] is True
    password = 'isolated-frameworks-account-delete-password'
    with Session(harness.engine) as db:
        if action == 'suspension':
            db.add(AdminOwner(id=1, user_id=2))
        if action == 'account-delete':
            db.get(main.User, 1).password_hash = main.passwords.hash(password)
        if action == 'teen-attestation':
            db.delete(db.get(main.AccountAgeAttestation, 1))
        db.commit()
    client.app.include_router(admin_router)
    monkeypatch.setattr('admin_services.revoke_sessions', lambda user_id: None)
    if action == 'teen-attestation':
        monkeypatch.setattr(main.settings, 'age_gate_enabled', True)
        monkeypatch.setattr(main.settings, 'teen_registration_enabled', True)

    def revoke():
        if action == 'suspension':
            return client.patch('/api/admin/users/1/status', headers=OTHER,
                                json={'status': 'suspended', 'expected_version': 0, 'reason': 'Test broadcast safety.'}).status_code
        if action == 'account-delete':
            return client.post('/api/account/delete', headers=AUTH,
                               json={'password': password, 'confirmation': 'DELETE'}).status_code
        if action == 'teen-attestation':
            today = date.today()
            input_data = EligibilityInput(eligibility_contract=ELIGIBILITY_CONTRACT, accepted_policies=True,
                                          policy_version=ELIGIBILITY_POLICY_VERSION,
                                          date_of_birth=date(today.year - 15, 1, 1).isoformat())
            with Session(harness.engine) as db:
                from fastapi import HTTPException
                try:
                    result = asyncio.run(confirm_age(input_data, db, db.get(main.User, 1)))
                    assert result == {'age_band': '13-15', 'teen_restricted': True}
                    return 200
                except HTTPException as exc:
                    return exc.status_code
        return client.post('/api/account/privacy', headers=AUTH,
                           json={'profile_visibility': 'private', 'discoverable': False}).status_code

    monkeypatch.setenv(adapter.ENV_PREFIX + 'ENABLED', '0')
    provider['edge_status'] = 200
    assert revoke() == 503 and provider['stream'] is None
    with Session(harness.engine) as db:
        assert db.get(main.User, 1) is not None
        assert db.get(AdminUserState, 1) is None
        assert db.get(AccountState, 1) is None
        assert db.get(live.LiveStream, row['id']).playback_url == PLAYBACK_URL
    provider['edge_status'] = 410
    assert revoke() == 200
    with Session(harness.engine) as db:
        saved = db.get(live.LiveStream, row['id'])
        if action == 'account-delete':
            assert db.get(main.User, 1) is None and saved is None
        else:
            assert saved.status == 'ended' and saved.publish_enabled is False and saved.playback_url is None
        if action == 'suspension':
            assert db.get(AdminUserState, 1).status == 'suspended'
        if action == 'teen-attestation':
            assert db.get(main.AccountAgeAttestation, 1).age_band == '13-15'


@pytest.mark.parametrize('operation', ['ZiipaSyntheticCreate', 'ZiipaSyntheticViewer'])
def test_in_flight_frameworks_receipt_cannot_undo_stop(harness, provider, operation):
    client = harness.client
    row = create(harness)
    route = '/api/live/streams/' + row['id']
    if operation == 'ZiipaSyntheticViewer':
        start(harness, row)
        provider['stream']['ingest']['isLive'] = True

    def stop_requested():
        with Session(harness.engine) as db:
            saved = db.get(live.LiveStream, row['id'])
            saved.status, saved.publish_enabled = 'ending', False
            db.commit()

    provider['hooks'][operation] = stop_requested
    if operation == 'ZiipaSyntheticCreate':
        result = client.post(route + '/start', headers=AUTH, json={'confirm_public': True})
        assert result.status_code == 409
    else:
        result = client.get(route, headers=AUTH)
        assert result.status_code == 200 and result.json()['live'] is False
        assert result.json()['playback_url'] is None
    assert client.post(route + '/ingest', headers=AUTH).status_code == 409
    assert client.post(route + '/end', headers=AUTH).json()['status'] == 'ended'
    assert provider['stream'] is None


def test_public_routes_do_not_share_or_persist_ephemeral_viewer_parameters(harness, provider):
    row = create(harness)
    start(harness, row)
    provider['stream']['ingest']['isLive'] = True
    prefix = f'https://{PLAYBACK_HOST}/us-1'
    playlist = f'{prefix}/hls/{PLAYBACK_ID}/index.m3u8'
    whep = f'{prefix}/whep/{PLAYBACK_ID}'
    for turn in (1, 2):
        provider['HLS'] = playlist + f'?session=private-{turn}'
        provider['WHEP'] = whep + f'?session=private-{turn}'
        result = harness.client.get('/api/live/streams/' + row['id'], headers=AUTH)
        assert result.status_code == 200
        assert result.json()['playback_url'] == playlist and result.json()['whep_url'] == whep
        feed = harness.client.get('/api/live/public')
        assert feed.json()[0]['whep_url'] == whep
        assert 'private-' not in result.text + feed.text
        count = len(provider['calls'])
        assert harness.client.get('/api/live/public/' + row['id']).json()['whep_url'] == whep
        assert len(provider['calls']) == count
        with Session(harness.engine) as db:
            assert db.get(live.LiveStream, row['id']).playback_url == playlist


@pytest.mark.parametrize('protocol,path', [
    ('HLS', 'hls/other/index.m3u8'), ('WHEP', 'whep/other'),
    ('HLS', 'a/../hls/fixture-playback/index.m3u8'),
    ('WHEP', 'webrtc/fixture-playback'), ('WHEP', 'whep/fixture-playback%2fkey'),
    ('WHEP', 'whep/fixture-playback#fragment'), ('WHEP', 'node/whep/fixture-playback'),
])
def test_live_mismatched_viewer_route_is_never_public(harness, provider, protocol, path):
    row = create(harness)
    start(harness, row)
    provider['stream']['ingest']['isLive'] = True
    provider[protocol] = f'https://{PLAYBACK_HOST}/{path}'
    assert harness.client.get('/api/live/public/' + row['id']).status_code == 503
    assert not harness.client.get('/api/live/public').json()
