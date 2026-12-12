import base64
from contextlib import contextmanager
from dataclasses import replace
from datetime import datetime, timedelta, timezone
import json
from urllib.parse import parse_qs

import httpx
import pytest
from cryptography.hazmat.primitives.asymmetric import ec
from pydantic import SecretStr

import frameworks_live
import frameworks_live_probe as probe
from frameworks_live import (AUDIENCE, CLAIM, GRAPHQL, FrameWorks, FrameWorksConfig, ProbeError,
                             _check_month_to_date, official_free_cluster)


def _clock(offset=0):
    return (datetime.now(timezone.utc) + timedelta(seconds=offset)).isoformat()


def _status():
    month_start = datetime.now(timezone.utc).replace(day=1, hour=0, minute=0, second=0, microsecond=0)
    return {'billingStatus': {'currentTier': {'tierName': 'free', 'basePrice': 0, 'billingPeriod': 'monthly'},
                              'collectionReady': False, 'outstandingAmount': 0,
                              'subscription': {'tenantId': 'tenant-1', 'automaticPrepaidUsage': False},
                              'invoicePreview': None,
                              'liveUsage': {'tenantId': 'tenant-1', 'periodStart': month_start.isoformat(),
                                            'periodEnd': _clock(), 'viewerHours': 0}},
            'billingLifecycle': {'effectiveBasePrice': '0.00', 'pendingTier': None},
            'automaticTopup': {'enabled': False},
            'capabilities': {'observedAt': _clock(), 'clusters': [{'clusterId': 'free-cluster',
                              'clusterName': 'Media EU 1', 'role': 'official', 'accessLevel': 'shared',
                              'media': {'ingest': True, 'playback': True}}]},
            'streamingConfig': {'officialClusterLabel': 'Media EU 1',
                                'officialIngestDomain': 'ingest.frameworks.network',
                                'officialEdgeDomain': 'edge.frameworks.network', 'officialPlayDomain': None}}


def _config():
    return FrameWorksConfig(tenant_id='tenant-1', api_token=SecretStr('TEST-TOKEN-ONLY-000000'),
                            cluster_id='free-cluster', ingest_host='ingest.frameworks.network',
                            playback_host='edge.frameworks.network', playback_kid='synthetic-key',
                            playback_key=ec.generate_private_key(ec.SECP256R1()))


def test_disabled_by_default():
    with pytest.raises(ProbeError, match='disabled'):
        FrameWorksConfig.from_env({'ZIIPA_FRAMEWORKS_API_TOKEN': 'TEST-TOKEN-ONLY-000000'})


@pytest.mark.parametrize(('section', 'key', 'value'), [
    ('billingStatus', 'collectionReady', True),
    ('billingStatus', 'currentTier', {'tierName': 'production', 'basePrice': 49}),
    ('billingStatus', 'subscription', {'tenantId': 'other', 'automaticPrepaidUsage': False}),
    ('billingStatus', 'subscription', {'tenantId': 'tenant-1', 'automaticPrepaidUsage': True}),
    ('billingLifecycle', 'effectiveBasePrice', '0.01'),
    ('billingLifecycle', 'pendingTier', {'tierName': 'payg', 'basePrice': 0}),
    ('automaticTopup', 'enabled', True),
    ('capabilities', 'observedAt', _clock(-300)),
    ('streamingConfig', 'officialEdgeDomain', 'other.frameworks.network'),
])
def test_free_checks_require_fresh_unambiguous_verified_state(section, key, value):
    data = _status()
    data[section][key] = value
    with httpx.Client(transport=httpx.MockTransport(lambda _: httpx.Response(200, json={'data': data}))) as c:
        with pytest.raises(ProbeError):
            FrameWorks(_config(), c).assert_free_route()


@pytest.mark.parametrize(('observation', 'field'), [('usage', 'periodEnd'), ('route', 'observedAt')])
def test_provider_clock_skew_accepts_21_seconds_and_rejects_31(monkeypatch, observation, field):
    class FixedClock(datetime):
        @classmethod
        def now(cls, tz):
            return cls(2026, 12, 11, 19, tzinfo=tz)

    monkeypatch.setattr(frameworks_live, 'datetime', FixedClock)
    data = _status()
    usage = data['billingStatus']['liveUsage']
    usage.update(periodStart='2026-12-01T00:00:00Z', periodEnd='2026-12-11T19:00:00Z')
    route = data['capabilities']
    route['observedAt'] = '2026-12-11T19:00:00Z'
    dates = usage if observation == 'usage' else route
    with httpx.Client(transport=httpx.MockTransport(lambda _: httpx.Response(200, json={'data': data}))) as c:
        provider = FrameWorks(_config(), c)
        dates[field] = '2026-12-11T19:00:21Z'
        provider.assert_free_route()
        dates[field] = '2026-12-11T19:00:31Z'
        with pytest.raises(ProbeError):
            provider.assert_free_route()


@pytest.mark.parametrize('preview', [None, {'periodStart': '2026-12-05T00:00:00Z',
                                           'periodEnd': '2027-01-05T00:00:00Z'}])
def test_month_to_date_usage_uses_real_billing_start_and_recent_observation(preview):
    now = datetime(2026, 12, 11, 19, tzinfo=timezone.utc)
    start = preview['periodStart'] if preview else '2026-12-01T00:00:00Z'
    usage = {'periodStart': start, 'periodEnd': '2026-12-11T18:59:59Z', 'viewerHours': 1}
    _check_month_to_date({'invoicePreview': preview}, usage, now)


@pytest.mark.parametrize(('key', 'invalid'), [
    ('periodStart', '2026-12-11T18:48:01Z'),  # Fresh, partial period.
    ('periodEnd', '2026-12-11T18:58:00Z'),  # Stale provider observation.
    ('periodEnd', '2027-01-01T00:00:00Z'),  # Billing boundary is not an observation.
    ('viewerHours', 167),  # Includes more than the month's Free allowance.
])
def test_month_to_date_usage_must_cover_full_period_and_have_allowance(key, invalid):
    now = datetime(2026, 12, 11, 19, tzinfo=timezone.utc)
    usage = {'periodStart': '2026-12-01T00:00:00Z', 'periodEnd': '2026-12-11T18:59:59Z', 'viewerHours': 1}
    usage[key] = invalid
    with pytest.raises(ProbeError, match='viewing allowance'):
        _check_month_to_date({'invoicePreview': None}, usage, now)


def _preferred_status():
    data = _status()
    clusters = data['capabilities']['clusters']
    clusters[0].update(role='preferred', accessLevel='subscriber')
    clusters.append(dict(clusters[0], clusterId='other-cluster', clusterName='Media US 1',
                         role='subscribed', accessLevel='shared'))
    data['streamingConfig'].update(preferredClusterLabel='Media EU 1',
                                   ingestDomain='ingest.frameworks.network', edgeDomain='edge.frameworks.network')
    return data


def test_current_hosted_preferred_route_can_match_official_if_manually_pinned():
    data = _preferred_status()
    with httpx.Client(transport=httpx.MockTransport(lambda _: httpx.Response(200, json={'data': data}))) as c:
        FrameWorks(_config(), c).assert_free_route()
        with pytest.raises(ProbeError, match='configured cluster'):
            FrameWorks(replace(_config(), cluster_id='other-cluster'), c).assert_free_route()


@pytest.mark.parametrize(('field', 'value'), [
    ('preferredClusterLabel', 'Media US 1'), ('ingestDomain', 'other.frameworks.network'),
    ('edgeDomain', 'other.frameworks.network'),
])
def test_preferred_cluster_cannot_use_another_route_alias(field, value):
    data = _preferred_status()
    data['streamingConfig'][field] = value
    with pytest.raises(ProbeError, match='official Free route'):
        official_free_cluster(data['capabilities'], data['streamingConfig'],
                              'ingest.frameworks.network', 'edge.frameworks.network')


def test_official_cluster_name_collision_is_not_routed():
    data = _preferred_status()
    data['capabilities']['clusters'][1]['clusterName'] = 'Media EU 1'
    with pytest.raises(ProbeError, match='one official Free cluster'):
        official_free_cluster(data['capabilities'], data['streamingConfig'],
                              'ingest.frameworks.network', 'edge.frameworks.network')


class FakeGateway:
    def __init__(self, lease, *, public_segment=False, foreign_route=None, ambiguous_create=False,
                 pending_delete=False, stale_playback=False, deep_read_error=False, identity_error=None):
        self.lease = lease
        self.name = self.policy = None
        self.live = self.deleted = False
        self.calls = []
        self.public_segment = public_segment
        self.foreign_route = foreign_route
        self.ambiguous_create = ambiguous_create
        self.missing_delete = None
        self.pending_delete = pending_delete
        self.stale_playback = stale_playback
        self.deep_read_error = deep_read_error
        self.identity_error = identity_error

    def stream(self):
        return {'id': 'U3RyZWFtOjEyMw==', 'streamId': '51dd7343-a238-43bc-8b23-6735cf494fcc',
                'name': self.name, 'playbackId': 'synthetic-123', 'record': False,
                'ingestMode': 'PUSH', 'playbackPolicy': self.policy}

    def __call__(self, request):
        if str(request.url) != GRAPHQL:
            assert request.url.host == 'edge.frameworks.network' and request.method == 'GET'
            assert 'Authorization' not in request.headers
            path = request.url.path
            params = parse_qs(request.url.query.decode('ascii'))
            assert 'tkn' not in params
            if self.deleted and self.stale_playback:
                return httpx.Response(200, content=b'#EXTM3U\nsegment.ts\n')
            if self.deleted or not self.live:
                return httpx.Response(404)
            viewer = params.get('fwjwt', [None])[0]
            if not viewer and not (self.public_segment and path.endswith('.ts')):
                return httpx.Response(403)
            if viewer and _claims(viewer)[CLAIM] != 'synthetic-123' and not path.endswith(self.foreign_route or '.never'):
                return httpx.Response(403)
            return httpx.Response(200, content=b'#EXTM3U\nsegment.ts\n' if path.endswith('.m3u8') else b'synthetic')

        assert request.headers['Authorization'] == 'Bearer TEST-TOKEN-ONLY-000000'
        payload = json.loads(request.content)
        operation = payload['query'].split()[1].split('(')[0]
        variables = payload['variables']
        self.calls.append(operation)
        if operation == 'ZiipaFreeStatus':
            data = _status()
        elif operation == 'ZiipaSyntheticCreate':
            assert self.lease.exists()
            assert variables['input'] == {'name': json.loads(self.lease.read_text())['name'],
                                          'record': False, 'liveVideoAbr': 'OFF', 'ingestMode': 'PUSH'}
            if self.ambiguous_create:
                return httpx.Response(502, json={'errors': [{'message': 'confidential-provider-error'}]})
            self.name = variables['input']['name']
            data = {'createStream': dict(self.stream(), __typename='Stream', streamKey='TEST-INGEST-ONLY-000000')}
        elif operation == 'ZiipaSyntheticPolicy':
            assert not self.live and variables['input']['streamId'] == self.stream()['id']
            self.policy = variables['input']['policy']
            assert self.policy == {'type': 'JWT', 'jwt': {'allowedKids': ['synthetic-key'],
                                   'requiredAudience': [AUDIENCE], 'requiredClaimsJson': [
                                   {'name': CLAIM, 'jsonValue': '"synthetic-123"'}]}}
            data = {'setPlaybackPolicy': dict(self.stream(), __typename='Stream')}
        elif operation == 'ZiipaSyntheticAccess':
            claims = _claims(variables['input']['viewerToken'])
            assert claims['exp'] - claims['iat'] == 90
            assert variables['input']['fireWebhook'] is False
            data = {'testPlaybackAccess': {'__typename': 'PlaybackAccessDecision', 'policyType': 'jwt',
                                           'allowed': claims[CLAIM] == 'synthetic-123'}}
        elif operation == 'ZiipaSyntheticStream':
            assert variables['id'] == self.stream()['id']
            if self.deep_read_error:
                return httpx.Response(200, json={'data': {'stream': None}, 'errors': [
                    {'path': ['stream', 'recordings'], 'extensions': {'code': 'UNAVAILABLE'}}]})
            data = {'stream': None if self.deleted else dict(self.stream(), ingest={'isLive': self.live},
                                                             recordings={'totalCount': 0}, pushTargets=[])}
        elif operation == 'ZiipaSyntheticIdentity':
            assert variables['id'] == self.stream()['id']
            if self.identity_error:
                path, code = self.identity_error
                return httpx.Response(200, json={'data': {'stream': None}, 'errors': [
                    {'path': path, 'extensions': {'code': code}}]})
            identity = {attr: self.stream()[attr] for attr in ('id', 'streamId', 'playbackId', 'name')}
            data = {'stream': None if self.deleted else identity}
        elif operation == 'ZiipaSyntheticIngest':
            assert self.policy and variables['key'] == 'TEST-INGEST-ONLY-000000'
            data = {'resolveIngestEndpoint': {'primary': {'whipUrl': 'https://ingest.frameworks.network/whip/secret',
                       'clusterId': 'free-cluster'}, 'metadata': {'streamId': self.stream()['streamId'],
                       'tenantId': 'tenant-1', 'recordingEnabled': False}}}
        elif operation == 'ZiipaSyntheticViewer':
            assert request.headers['X-Frameworks-Playback-JWT']
            data = {'resolveViewerEndpoint': {'primary': {'protocol': 'HLS',
                     'url': 'https://edge.frameworks.network/synthetic-123.m3u8?tkn=server-capability'},
                     'metadata': {'contentId': 'synthetic-123', 'isLive': self.live}}}
        elif operation == 'ZiipaSyntheticFind':
            data = {'streamsConnection': {'nodes': [self.stream()] if self.name and not self.deleted else [],
                                          'pageInfo': {'hasNextPage': False}}}
        elif operation == 'ZiipaSyntheticDelete':
            assert not self.live and variables['id'] == self.stream()['id']
            if self.missing_delete is not None:
                return httpx.Response(200, json={'data': {'deleteStream': self.missing_delete}})
            self.deleted = not self.pending_delete
            data = {'deleteStream': {'__typename': 'DeleteSuccess', 'success': True,
                                     'deletedId': self.stream()['id'], 'pending': self.pending_delete}}
        else:
            pytest.fail('Unexpected control-plane operation: ' + operation)
        return httpx.Response(200, json={'data': data})


def _claims(viewer):
    token = viewer.split('.')[1]
    return json.loads(base64.urlsafe_b64decode(token + '=' * (-len(token) % 4)))


@pytest.fixture
def mock_publisher(monkeypatch):
    def connect(gateway):
        @contextmanager
        def publish(_, __, ___):
            assert gateway.calls[-1] == 'ZiipaSyntheticIngest'
            gateway.live = True
            try:
                yield type('Proxy', (), {'failed': False})(), type('Process', (), {'poll': lambda self: None})()
            finally:
                gateway.live = False

        monkeypatch.setattr(probe, '_publisher', publish)
        monkeypatch.setattr(probe, '_decode', lambda _, segment: segment == b'synthetic')
    return connect


def test_synthetic_probe_authorizes_before_ingest_and_deletes(tmp_path, mock_publisher):
    lease = tmp_path / 'lease.json'
    gateway = FakeGateway(lease)
    mock_publisher(gateway)
    with httpx.Client(transport=httpx.MockTransport(gateway)) as client:
        probe.run_probe(FrameWorks(_config(), client), lease, 'unused-ffmpeg')
    assert gateway.deleted and not lease.exists()
    assert gateway.calls[:6] == ['ZiipaFreeStatus', 'ZiipaSyntheticCreate', 'ZiipaSyntheticPolicy',
                                 'ZiipaSyntheticAccess', 'ZiipaSyntheticAccess', 'ZiipaSyntheticStream']


def test_unsigned_segment_is_detected_and_stream_is_cleaned_up(tmp_path, mock_publisher):
    lease = tmp_path / 'lease.json'
    gateway = FakeGateway(lease, public_segment=True)
    mock_publisher(gateway)
    with httpx.Client(transport=httpx.MockTransport(gateway)) as client:
        with pytest.raises(ProbeError, match='accessible without'):
            probe.run_probe(FrameWorks(_config(), client), lease, 'unused-ffmpeg')
    assert gateway.deleted and not lease.exists()


@pytest.mark.parametrize('suffix', ['.m3u8', '.ts'])
def test_foreign_player_claim_is_rejected_at_the_edge(tmp_path, mock_publisher, suffix):
    lease = tmp_path / 'lease.json'
    gateway = FakeGateway(lease, foreign_route=suffix)
    mock_publisher(gateway)
    with httpx.Client(transport=httpx.MockTransport(gateway)) as client:
        with pytest.raises(ProbeError, match='token for another stream'):
            probe.run_probe(FrameWorks(_config(), client), lease, 'unused-ffmpeg')
    assert gateway.deleted and not lease.exists()


def test_ambiguous_create_cannot_retry_or_expose_provider_response(tmp_path):
    lease = tmp_path / 'lease.json'
    gateway = FakeGateway(lease, ambiguous_create=True)
    with httpx.Client(transport=httpx.MockTransport(gateway)) as client:
        provider = FrameWorks(_config(), client)
        with pytest.raises(ProbeError, match='reconcile') as exc:
            probe.run_probe(provider, lease, 'unused-ffmpeg')
        assert 'confidential-provider-error' not in str(exc.value)
        with pytest.raises(ProbeError, match='local lease'):
            probe.run_probe(provider, lease, 'unused-ffmpeg')
    assert gateway.calls.count('ZiipaSyntheticCreate') == 1
    assert lease.exists()


def test_pending_delete_preserves_lease_without_credentials(tmp_path, mock_publisher):
    lease = tmp_path / 'lease.json'
    gateway = FakeGateway(lease, pending_delete=True)
    mock_publisher(gateway)
    with httpx.Client(transport=httpx.MockTransport(gateway)) as client:
        provider = FrameWorks(_config(), client)
        with pytest.raises(ProbeError, match='completed synthetic stream deletion'):
            probe.run_probe(provider, lease, 'unused-ffmpeg')
        state = lease.read_text()
        assert 'synthetic-123' in state
        assert all(secret not in state for secret in ('TOKEN', 'INGEST', 'private', 'tkn', 'fwjwt'))
        assert json.loads(state)['delete_attempted'] is True
        gateway.deleted = True  # The accepted deletion already hides the stream.
        gateway.identity_error = (['stream'], 'NOT_FOUND')
        with pytest.raises(ProbeError, match='completed synthetic stream deletion'):
            probe._cleanup(provider, lease, json.loads(state))
        assert lease.exists() and json.loads(lease.read_text())['delete_attempted'] is True
        gateway.pending_delete = False
        probe._cleanup(provider, lease, json.loads(lease.read_text()))
    assert gateway.calls.count('ZiipaSyntheticDelete') == 3 and not lease.exists()


def test_nested_stream_read_failure_does_not_block_exact_cleanup(tmp_path):
    lease = tmp_path / 'lease.json'
    gateway = FakeGateway(lease, deep_read_error=True)
    with httpx.Client(transport=httpx.MockTransport(gateway)) as client:
        with pytest.raises(ProbeError, match='requested operation'):
            probe.run_probe(FrameWorks(_config(), client), lease, 'unused-ffmpeg')
    assert gateway.calls[-3:] == ['ZiipaSyntheticStream', 'ZiipaSyntheticIdentity', 'ZiipaSyntheticDelete']
    assert gateway.deleted and not lease.exists()


@pytest.mark.parametrize(('error', 'message'), [
    ((['stream'], 'FORBIDDEN'), 'requested operation'),
    ((['stream', 'recordings'], 'NOT_FOUND'), 'requested operation'),
    ((['stream'], 'NOT_FOUND'), 'inconsistent synthetic stream'),
])
def test_missing_or_inaccessible_identity_cannot_clear_conflicting_lease(tmp_path, error, message):
    lease = tmp_path / 'lease.json'
    gateway = FakeGateway(lease, deep_read_error=True, identity_error=error)
    with httpx.Client(transport=httpx.MockTransport(gateway)) as client:
        with pytest.raises(ProbeError, match=message):
            probe.run_probe(FrameWorks(_config(), client), lease, 'unused-ffmpeg')
    assert 'ZiipaSyntheticDelete' not in gateway.calls and lease.exists()


def test_confirmed_delete_can_retry_stale_playback_without_redeleting(tmp_path, mock_publisher):
    lease = tmp_path / 'lease.json'
    gateway = FakeGateway(lease, stale_playback=True)
    mock_publisher(gateway)
    with httpx.Client(transport=httpx.MockTransport(gateway)) as client:
        provider = FrameWorks(_config(), client)
        with pytest.raises(ProbeError, match='viewer route was not verified closed'):
            probe.run_probe(provider, lease, 'unused-ffmpeg')
        state = json.loads(lease.read_text())
        assert state['deleted'] is True and gateway.deleted and '?' not in state['playback']
        gateway.stale_playback = False
        probe._cleanup(provider, lease, state)
    assert gateway.calls.count('ZiipaSyntheticDelete') == 1 and not lease.exists()


def test_ffmpeg_does_not_inherit_provider_credentials(monkeypatch):
    monkeypatch.setenv('ZIIPA_FRAMEWORKS_API_TOKEN', 'private')
    monkeypatch.setenv('ZIIPA_FRAMEWORKS_PLAYBACK_PEM', 'private')
    monkeypatch.setenv('PROBE_TEST_CHILD_INHERIT', 'public')
    assert 'ZIIPA_FRAMEWORKS_API_TOKEN' not in probe._ffmpeg_env()
    assert 'ZIIPA_FRAMEWORKS_PLAYBACK_PEM' not in probe._ffmpeg_env()
    assert probe._ffmpeg_env()['PROBE_TEST_CHILD_INHERIT'] == 'public'


def test_delayed_delete_requires_same_principal_exact_confirmations_and_closed_playback(tmp_path, mock_publisher):
    lease = tmp_path / 'lease.json'
    gateway = FakeGateway(lease, pending_delete=True)
    mock_publisher(gateway)
    with httpx.Client(transport=httpx.MockTransport(gateway)) as client:
        provider = FrameWorks(_config(), client)
        with pytest.raises(ProbeError, match='Retry cleanup'):
            probe.run_probe(provider, lease, 'unused-ffmpeg')
        state = json.loads(lease.read_text())
        missing = dict(__typename='NotFoundError', resourceType='Stream',
                       resourceId=gateway.stream()['id'], code='NOT_FOUND')
        gateway.missing_delete = missing
        with pytest.raises(ProbeError, match='conflicting'):
            probe._cleanup(provider, lease, state)
        gateway.deleted = True
        for field in ('resourceId', 'resourceType', 'code', '__typename'):
            gateway.missing_delete = {**missing, field: 'other'}
            with pytest.raises(ProbeError, match='did not confirm'):
                probe._cleanup(provider, lease, state)
        gateway.missing_delete = missing
        other = FrameWorks(replace(_config(), api_token=SecretStr('OTHER_API_TOKEN')), client)
        with pytest.raises(ProbeError, match='did not confirm'):
            probe._cleanup(other, lease, state)
        with pytest.raises(ProbeError, match='did not confirm'):
            probe._cleanup(provider, lease, {k: v for k, v in state.items() if k != 'pending_scope'})
        assert lease.exists()
        gateway.stale_playback = True
        with pytest.raises(ProbeError, match='not verified closed'):
            probe._cleanup(provider, lease, state)
        gateway.stale_playback = False
        probe._cleanup(provider, lease, json.loads(lease.read_text()))
        assert not lease.exists()


def test_probe_preserves_initial_failure_when_cleanup_is_pending(tmp_path):
    lease = tmp_path / 'lease.json'
    gateway = FakeGateway(lease, pending_delete=True, deep_read_error=True)
    with httpx.Client(transport=httpx.MockTransport(gateway)) as client:
        with pytest.raises(ProbeError, match='requested operation.*Retry cleanup'):
            probe.run_probe(FrameWorks(_config(), client), lease, 'unused-ffmpeg')
    assert lease.exists() and 'TOKEN' not in lease.read_text()


@pytest.mark.parametrize('fault', [
    'none', 'tenant', 'tenant-missing', 'no-access', 'different-key', 'another-stream',
    'recording', 'wrong-cluster', 'wrong-edge', 'query', 'path', 'paid',
])
def test_regional_whip_requires_access_and_exact_binding(fault, monkeypatch):
    from frameworks_broadcasts import FrameWorksBroadcasts, BroadcastStream
    cfg = replace(_config(), cluster_id='media-eu-1',
                  ingest_host='edge-ingest.media-eu-1.frameworks.network',
                  playback_host='edge-egress.media-eu-1.frameworks.network')
    provider = FrameWorksBroadcasts(cfg, None)
    status = _preferred_status()
    status['streamingConfig'].update(ingestDomain=cfg.ingest_host, officialIngestDomain=cfg.ingest_host,
                                     edgeDomain=cfg.playback_host, officialEdgeDomain=cfg.playback_host)
    eu, us = status['capabilities']['clusters']
    eu['clusterId'] = cfg.cluster_id
    us['clusterId'] = 'media-us-1'
    sid = '51dd7343-a238-43bc-8b23-6735cf494fcc'
    stream = BroadcastStream('ziipa-live-' + 'a'*32, 'relay:' + sid, sid, 'sample-video')
    key = 'owner-visible-stream-key'
    owned = dict(id=stream.relay_id, name=stream.name, streamId=sid, playbackId=stream.playback_id,
                 record=False, ingestMode='PUSH', playbackPolicy=None, streamKey=key,
                 pushTargets=[], recordings={'totalCount': 0})
    expected = f'https://{frameworks_live.US_EDGE}/route-1/webrtc/{key}'
    meta = dict(tenantId='', streamId=stream.relay_id, recordingEnabled=False)
    primary = dict(clusterId='media-us-1', whipUrl=expected)
    if fault == 'tenant':
        meta['tenantId'] = 'someone-else'
    if fault == 'tenant-missing':
        del meta['tenantId']
    if fault == 'no-access':
        us['accessLevel'] = 'none'
    if fault == 'another-stream':
        meta['streamId'] = 'another-stream'
    if fault == 'recording':
        meta['recordingEnabled'] = True
    if fault == 'wrong-cluster':
        primary['clusterId'] = 'media-eu-1'
    if fault == 'wrong-edge':
        primary['whipUrl'] = expected.replace('.network/', '.network.invalid/')
    if fault == 'query':
        primary['whipUrl'] += '?redirect=outside'
    if fault == 'path':
        primary['whipUrl'] = expected.replace('/route-1/', '/../')
    if fault == 'paid':
        status['automaticTopup']['enabled'] = True

    def send(query, variables=None, **options):
        if query == frameworks_live.FREE_STATUS:
            return status
        if query == frameworks_live.INGEST:
            assert variables['key'] == key
            if fault == 'different-key':
                owned['streamKey'] = 'different-secret-key'
            return {'resolveIngestEndpoint': {'primary': primary, 'metadata': meta}}
        assert variables == {'id': stream.relay_id}
        return {'stream': dict(owned)}

    monkeypatch.setattr(provider, '_graphql', send)
    if fault == 'none':
        assert provider.owner_ingest(stream) == (expected, key)
    else:
        with pytest.raises(ProbeError):
            provider.owner_ingest(stream)



def test_private_whip_sends_stereo_opus_without_provider_url_in_arguments(monkeypatch):
    from unittest.mock import MagicMock
    mock = MagicMock()
    monkeypatch.setattr(probe.subprocess, 'Popen', mock)
    remote = 'https://ingest.frameworks.network/webrtc/private'
    with probe._publisher('ffmpeg', remote, 'ingest.frameworks.network'):
        args = mock.call_args.args[0]
        assert args[args.index('-c:a')+1] == 'libopus'
        assert args[args.index('-ac')+1] == '2'
        assert args[-1].startswith('http://127.0.0.1:')
        assert remote not in args


def test_media_denial_checks_are_isolated_from_signed_cookies_and_api_credentials():
    observed = []
    host = 'edge.frameworks.network'
    url = 'https://' + host + '/synthetic.m3u8'

    def handler(request):
        assert 'cookie' not in request.headers and 'authorization' not in request.headers
        assert 'api_token' not in request.url.params
        viewer = request.url.params.get('fwjwt')
        observed.append(viewer)
        if viewer == 'owner':
            return httpx.Response(200, headers={'Set-Cookie': 'signed=true; Secure; Path=/'},
                                  content=b'#EXTM3U\npart.ts\n')
        return httpx.Response(403)

    with httpx.Client(transport=httpx.MockTransport(handler), auth=('api', 'fixture'),
                      params={'api_token': 'fixture'}, cookies={'old': 'fixture'}) as client:
        assert probe._manifest(client, url, host, 'owner', 'wrong') == ['part.ts']
        assert client.cookies.get('signed') == 'true'
    assert observed == ['owner', None, 'wrong']
