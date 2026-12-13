"""FrameWorks control plane with a separately scoped synthetic Live probe."""
import base64
from dataclasses import dataclass, field
from datetime import datetime, timedelta, timezone
from decimal import Decimal, InvalidOperation
import json
import os
import re
import time
from urllib.parse import urlsplit
from uuid import UUID

import httpx
from cryptography.exceptions import UnsupportedAlgorithm
from cryptography.hazmat.primitives import hashes, serialization
from cryptography.hazmat.primitives.asymmetric import ec, utils
from pydantic import SecretStr


GRAPHQL = 'https://bridge.frameworks.network/graphql'
AUDIENCE = 'ziipa-synthetic-live-probe'
CLAIM = 'ziipa_stream'
PROBE_NAME = re.compile(r'ziipa-synthetic-[0-9a-f]{32}\Z')
RELAY_ID = re.compile(r'[A-Za-z0-9_:/+=.-]{1,256}\Z')
PUBLIC_ID = re.compile(r'[A-Za-z0-9_-]{1,128}\Z')
MAX_CONTROL_BYTES = 128 * 1024
PROVIDER_CLOCK_SKEW_SECONDS = 30

FREE_STATUS = '''query ZiipaFreeStatus {
  billingStatus {
    currentTier { tierName basePrice billingPeriod }
    collectionReady outstandingAmount
    subscription { tenantId automaticPrepaidUsage }
    invoicePreview { periodStart periodEnd }
    liveUsage { tenantId periodStart periodEnd viewerHours }
  }
  billingLifecycle { effectiveBasePrice pendingTier { tierName basePrice } }
  automaticTopup { enabled }
  capabilities { observedAt clusters { clusterId clusterName role accessLevel media { ingest playback } } }
  streamingConfig {
    officialClusterLabel officialIngestDomain officialEdgeDomain officialPlayDomain
    preferredClusterLabel ingestDomain edgeDomain playDomain
  }
}'''

STREAM_IDENTITY = 'id streamId playbackId name record ingestMode'
PLAYBACK_POLICY = '''playbackPolicy {
  type jwt { allowedKids requiredAudience requiredClaimsJson { name jsonValue } }
}'''
CREATE_STREAM = '''mutation ZiipaSyntheticCreate($input: CreateStreamInput!) {
  createStream(input: $input) {
    __typename ... on Stream { ''' + STREAM_IDENTITY + ''' streamKey }
  }
}'''
SET_POLICY = '''mutation ZiipaSyntheticPolicy($input: SetPlaybackPolicyInput!) {
  setPlaybackPolicy(input: $input) {
    __typename ... on Stream { ''' + STREAM_IDENTITY + ' ' + PLAYBACK_POLICY + ''' }
  }
}'''
ACCESS = '''mutation ZiipaSyntheticAccess($input: TestPlaybackAccessInput!) {
  testPlaybackAccess(input: $input) {
    __typename ... on PlaybackAccessDecision { allowed policyType }
  }
}'''
INGEST = '''query ZiipaSyntheticIngest($key: String!) {
  resolveIngestEndpoint(streamKey: $key, protocol: WHIP) {
    primary { whipUrl clusterId }
    metadata { streamId tenantId recordingEnabled }
  }
}'''
PLAYBACK = '''query ZiipaSyntheticViewer($id: String!) {
  resolveViewerEndpoint(contentId: $id, protocol: HLS) {
    primary { protocol url }
    metadata { contentId isLive }
  }
}'''
READ_STREAM_IDENTITY = '''query ZiipaSyntheticIdentity($id: ID!) {
  stream(id: $id) { id streamId playbackId name }
}'''
READ_STREAM = '''query ZiipaSyntheticStream($id: ID!) {
  stream(id: $id) {
    ''' + STREAM_IDENTITY + ' ' + PLAYBACK_POLICY + '''
    ingest { isLive }
    recordings(page: {first: 1}) { totalCount }
    pushTargets { __typename }
  }
}'''
FIND_STREAM = '''query ZiipaSyntheticFind($name: String!) {
  streamsConnection(search: $name, page: {first: 10}) {
    nodes { ''' + STREAM_IDENTITY + ''' }
    pageInfo { hasNextPage }
  }
}'''
DELETE_STREAM = '''mutation ZiipaSyntheticDelete($id: ID!) {
  deleteStream(id: $id) {
    __typename
    ... on DeleteSuccess { success deletedId pending }
    ... on NotFoundError { code resourceType resourceId }
  }
}'''


class ProbeError(RuntimeError):
    """Sanitized operational failure. Provider payloads and URL secrets stay private."""


def _required(env, key, pattern, prefix='ZIIPA_FRAMEWORKS_'):
    value = env.get(prefix + key, '')
    if not pattern.fullmatch(value):
        raise ProbeError(f'FrameWorks configuration is missing or invalid: {key}.')
    return value


HOST = re.compile(r'[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?'
                  r'(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*\.frameworks\.network\Z')
TOKEN = re.compile(r'[\x21-\x7e]{16,4096}\Z')


@dataclass(frozen=True)
class FrameWorksRouteConfig:
    tenant_id: str
    api_token: SecretStr = field(repr=False)
    cluster_id: str
    ingest_host: str
    playback_host: str

    @classmethod
    def route_from_env(cls, env, prefix='ZIIPA_FRAMEWORKS_'):
        return dict(
            tenant_id=_required(env, 'TENANT_ID', RELAY_ID, prefix),
            api_token=SecretStr(_required(env, 'API_TOKEN', TOKEN, prefix)),
            cluster_id=_required(env, 'OFFICIAL_CLUSTER_ID', RELAY_ID, prefix),
            ingest_host=_required(env, 'INGEST_HOST', HOST, prefix),
            playback_host=_required(env, 'PLAYBACK_HOST', HOST, prefix),
        )


@dataclass(frozen=True)
class FrameWorksConfig(FrameWorksRouteConfig):
    playback_kid: str
    playback_key: ec.EllipticCurvePrivateKey = field(repr=False)

    @classmethod
    def from_env(cls, env=None):
        env = os.environ if env is None else env
        if env.get('ZIIPA_FRAMEWORKS_SYNTHETIC_ENABLED') != '1':
            raise ProbeError('The FrameWorks synthetic probe is disabled.')
        route = cls.route_from_env(env)
        try:
            pem = env.get('ZIIPA_FRAMEWORKS_PLAYBACK_PEM', '').replace('\\n', '\n')
            key = serialization.load_pem_private_key(pem.encode('ascii'), password=None)
        except (ValueError, TypeError, UnsupportedAlgorithm):
            raise ProbeError('The FrameWorks playback signing key is missing or invalid.') from None
        if not isinstance(key, ec.EllipticCurvePrivateKey) or not isinstance(key.curve, ec.SECP256R1):
            raise ProbeError('The FrameWorks playback signing key must use P-256.')
        return cls(**route, playback_kid=_required(env, 'PLAYBACK_KID', PUBLIC_ID), playback_key=key)


@dataclass(frozen=True)
class Stream:
    name_pattern = PROBE_NAME
    name: str
    relay_id: str
    raw_id: str
    playback_id: str

    @classmethod
    def from_provider(cls, raw, name):
        if not isinstance(raw, dict) or raw.get('name') != name or not cls.name_pattern.fullmatch(name):
            raise ProbeError('The provider did not identify the managed stream.')
        relay_id, raw_id, playback_id = (raw.get(k) for k in ('id', 'streamId', 'playbackId'))
        if (not isinstance(relay_id, str) or not RELAY_ID.fullmatch(relay_id)
                or not isinstance(playback_id, str) or not PUBLIC_ID.fullmatch(playback_id)):
            raise ProbeError('The provider returned an invalid synthetic stream identity.')
        try:
            if not isinstance(raw_id, str) or str(UUID(raw_id)) != raw_id:
                raise ValueError
        except ValueError:
            raise ProbeError('The provider returned an invalid synthetic stream UUID.') from None
        return cls(name, relay_id, raw_id, playback_id)


def media_url(url, hostname):
    if not isinstance(url, str) or len(url) > 4096 or any(c.isspace() or c == '\\' for c in url):
        raise ProbeError('The provider returned an invalid media URL.')
    try:
        parts = urlsplit(url)
    except ValueError:
        raise ProbeError('The provider returned an invalid media URL.') from None
    if parts.scheme != 'https' or parts.netloc != hostname or not parts.path or parts.fragment:
        raise ProbeError('The provider selected a media host outside the verified Free routes.')
    return url


def _number(value):
    if type(value) not in (int, float, str):
        raise ProbeError('The Free plan price or usage could not be verified.')
    try:
        number = Decimal(str(value))
    except InvalidOperation:
        raise ProbeError('The Free plan price or usage could not be verified.') from None
    if not number.is_finite() or number < 0:
        raise ProbeError('The Free plan price or usage could not be verified.')
    return number


def _object(value):
    if not isinstance(value, dict):
        raise ProbeError('FrameWorks returned incomplete verification data.')
    return value


def _timestamp(value):
    try:
        value = datetime.fromisoformat(value)
        if value.tzinfo is None:
            raise ValueError
        return value
    except (TypeError, ValueError):
        raise ProbeError('FrameWorks returned an invalid observation timestamp.') from None


def _check_month_to_date(billing, usage, current):
    if 'invoicePreview' not in billing:
        raise ProbeError('FrameWorks did not verify the current billing period.')
    preview = billing['invoicePreview']
    if preview is None:
        # FrameWorks uses the current UTC calendar month until there is an
        # invoice preview. Analytics ends at the time of the provider request.
        start = current.replace(day=1, hour=0, minute=0, second=0, microsecond=0)
        end = (start + timedelta(days=32)).replace(day=1)
    else:
        preview = _object(preview)
        start = _timestamp(preview.get('periodStart'))
        end = _timestamp(preview.get('periodEnd'))
    observed = _timestamp(usage.get('periodEnd'))
    if (not start <= current < end or end - start > timedelta(days=32)
            or _timestamp(usage.get('periodStart')) != start or not start < observed <= end
            or not -PROVIDER_CLOCK_SKEW_SECONDS <= (current - observed).total_seconds() <= 90
            or _number(usage.get('viewerHours')) * 60 >= 9999):
        raise ProbeError('The current Free viewing allowance could not be confirmed.')


def official_free_cluster(capabilities, domains, ingest_host, playback_host):
    clusters = _object(capabilities).get('clusters')
    domains = _object(domains)
    label = domains.get('officialClusterLabel')
    if not isinstance(clusters, list) or not isinstance(label, str) or not label:
        raise ProbeError('FrameWorks did not identify its official Free route.')
    if (not isinstance(ingest_host, str) or not HOST.fullmatch(ingest_host)
            or not isinstance(playback_host, str) or not HOST.fullmatch(playback_host)
            or domains.get('officialIngestDomain') != ingest_host
            or playback_host not in (domains.get('officialEdgeDomain'), domains.get('officialPlayDomain'))):
        raise ProbeError('The configured hosts do not match the official Free routes.')
    matching = [cluster for cluster in clusters if _object(cluster).get('clusterName') == label]
    if len(matching) != 1:
        raise ProbeError('FrameWorks did not identify one official Free cluster.')
    cluster = matching[0]
    cluster_id = cluster.get('clusterId')
    if (not isinstance(cluster_id, str) or not RELAY_ID.fullmatch(cluster_id)
            or sum(entry.get('clusterId') == cluster_id for entry in clusters) != 1
            or cluster.get('media') != {'ingest': True, 'playback': True}):
        raise ProbeError('FrameWorks did not confirm an active official Free cluster.')
    role = cluster.get('role'), cluster.get('accessLevel')
    if role == ('official', 'shared'):
        return cluster_id
    # The provider labels an official cluster as the preferred subscriber route
    # when both routes refer to the same cluster. Require exact domain evidence.
    if (role == ('preferred', 'subscriber') and domains.get('preferredClusterLabel') == label
            and domains.get('ingestDomain') == ingest_host
            and ((domains.get('officialEdgeDomain') == playback_host == domains.get('edgeDomain'))
                 or (domains.get('officialPlayDomain') == playback_host == domains.get('playDomain')))):
        return cluster_id
    raise ProbeError('FrameWorks did not confirm access to the configured official Free route.')


def transport():
    return httpx.Client(timeout=httpx.Timeout(6, connect=3), trust_env=False, follow_redirects=False)


# A Free tenant can prefer the EU gateway while the provider selects a
# subscribed shared US edge. Pin the observed node, never a tenant wildcard.
US_CLUSTER = 'media-us-1'
US_EDGE = 'edge-us-1.media-us-1.frameworks.network'


def pinned_us_edge(config):
    return (config.cluster_id == 'media-eu-1'
            and config.ingest_host == 'edge-ingest.media-eu-1.frameworks.network'
            and config.playback_host == 'edge-egress.media-eu-1.frameworks.network')


def playback_host(config, url):
    # Also used when checking an old manifest after provider access changes.
    if pinned_us_edge(config) and isinstance(url, str) and url.startswith('https://' + US_EDGE + '/'):
        return US_EDGE
    return config.playback_host


class FrameWorks:
    stream_type = Stream

    def __init__(self, config, client):
        self.config = config
        self.client = client
        self._us_shared = False

    def _graphql(self, query, variables=None, viewer=None, *, allow_missing_stream=False):
        headers = {'Authorization': 'Bearer ' + self.config.api_token.get_secret_value(),
                   'Accept': 'application/json'}
        if viewer is not None:
            headers['X-Frameworks-Playback-JWT'] = viewer
        try:
            with self.client.stream('POST', GRAPHQL, headers=headers,
                                    json={'query': query, 'variables': variables or {}}) as response:
                if response.status_code != 200:
                    raise ProbeError('FrameWorks did not accept the control-plane request.')
                buffer = bytearray()
                for chunk in response.iter_bytes(chunk_size=8192):
                    buffer.extend(chunk)
                    if len(buffer) > MAX_CONTROL_BYTES:
                        raise ProbeError('FrameWorks returned an oversized response.')
                payload = _object(json.loads(buffer))
        except (httpx.HTTPError, ValueError, UnicodeDecodeError):
            raise ProbeError('The FrameWorks control-plane response was unavailable or invalid.') from None
        errors = payload.get('errors')
        if errors:
            data = payload.get('data')
            if allow_missing_stream and data == {'stream': None} and isinstance(errors, list) and len(errors) == 1:
                error = _object(errors[0])
                if error.get('path') == ['stream'] and _object(error.get('extensions')).get('code') == 'NOT_FOUND':
                    return data
            raise ProbeError('FrameWorks did not verify the requested operation completely.')
        return _object(payload.get('data'))

    def assert_free_route(self):
        self._us_shared = False
        result = self._graphql(FREE_STATUS)
        billing = _object(result.get('billingStatus'))
        lifecycle = _object(result.get('billingLifecycle'))
        tier = _object(billing.get('currentTier'))
        subscription = _object(billing.get('subscription'))
        usage = _object(billing.get('liveUsage'))
        pending = lifecycle.get('pendingTier')
        if (subscription.get('tenantId') != self.config.tenant_id
                or usage.get('tenantId') != self.config.tenant_id
                or tier.get('tierName') != 'free' or tier.get('billingPeriod') != 'monthly'
                or _number(tier.get('basePrice')) != 0
                or _number(lifecycle.get('effectiveBasePrice')) != 0
                or _number(billing.get('outstandingAmount')) != 0
                or 'pendingTier' not in lifecycle or pending is not None
                or billing.get('collectionReady') is not False
                or _object(result.get('automaticTopup')).get('enabled') is not False):
            raise ProbeError('The configured tenant is not verified on the zero-charge Free plan.')
        if subscription.get('automaticPrepaidUsage') is not False:
            raise ProbeError('FrameWorks must confirm Free is selected with automatic prepaid activation off.')
        current = datetime.now(timezone.utc)
        _check_month_to_date(billing, usage, current)
        caps = _object(result.get('capabilities'))
        age = (current - _timestamp(caps.get('observedAt'))).total_seconds()
        if not -PROVIDER_CLOCK_SKEW_SECONDS <= age <= 90:
            raise ProbeError('FrameWorks did not supply a current official route observation.')
        resolved = official_free_cluster(caps, result.get('streamingConfig'),
                                         self.config.ingest_host, self.config.playback_host)
        if resolved != self.config.cluster_id:
            raise ProbeError('The provider-selected official cluster differs from the configured cluster.')

        shared = [c for c in caps['clusters'] if c.get('clusterId') == US_CLUSTER]
        self._us_shared = (pinned_us_edge(self.config) and len(shared) == 1
                           and shared[0].get('role') == 'subscribed'
                           and shared[0].get('accessLevel') == 'shared'
                           and shared[0].get('media') == {'ingest': True, 'playback': True})

    def create(self, name):
        if not self.stream_type.name_pattern.fullmatch(name):
            raise ProbeError('Invalid managed stream name.')
        raw = _object(self._graphql(CREATE_STREAM, {'input': {'name': name, 'record': False,
                      'ingestMode': 'PUSH', 'liveVideoAbr': 'OFF'}}).get('createStream'))
        if raw.get('__typename') != 'Stream':
            raise ProbeError('FrameWorks did not confirm synthetic stream creation.')
        # Return identity even if later gates fail so the probe can clean it up.
        return self.stream_type.from_provider(raw, name), raw

    def configure_playback(self, stream):
        policy = {'type': 'JWT', 'jwt': {'allowedKids': [self.config.playback_kid],
                  'requiredAudience': [AUDIENCE], 'requiredClaimsJson': [
                      {'name': CLAIM, 'jsonValue': json.dumps(stream.playback_id)}]}}
        result = self._graphql(SET_POLICY, {'input': {'streamId': stream.relay_id, 'policy': policy}})
        raw = _object(result.get('setPlaybackPolicy'))
        if raw.get('__typename') != 'Stream' or Stream.from_provider(raw, stream.name) != stream:
            raise ProbeError('FrameWorks did not confirm playback policy on the synthetic stream.')
        self._assert_policy(raw, stream)

    def _assert_policy(self, raw, stream):
        policy = _object(raw.get('playbackPolicy'))
        jwt = _object(policy.get('jwt'))
        expected_claim = [{'name': CLAIM, 'jsonValue': json.dumps(stream.playback_id)}]
        if (policy.get('type') != 'JWT' or jwt.get('allowedKids') != [self.config.playback_kid]
                or jwt.get('requiredAudience') != [AUDIENCE] or jwt.get('requiredClaimsJson') != expected_claim):
            raise ProbeError('FrameWorks did not verify stream-scoped playback authorization.')

    def viewer_token(self, claim):
        def encode(data):
            return base64.urlsafe_b64encode(data).rstrip(b'=')

        issued = int(time.time())
        header = {'alg': 'ES256', 'typ': 'JWT', 'kid': self.config.playback_kid}
        payload = {'aud': AUDIENCE, 'sub': 'ziipa-synthetic-probe', CLAIM: claim,
                   'iat': issued, 'nbf': issued - 3, 'exp': issued + 90}
        unsigned = b'.'.join(encode(json.dumps(part, separators=(',', ':')).encode()) for part in (header, payload))
        signature = self.config.playback_key.sign(unsigned, ec.ECDSA(hashes.SHA256()))
        r, s = utils.decode_dss_signature(signature)
        return (unsigned + b'.' + encode(r.to_bytes(32, 'big') + s.to_bytes(32, 'big'))).decode('ascii')

    def assert_playback_access(self, stream, viewer, wrong):
        # The media probe verifies the same policy independently at the edge.
        for token, expected in ((wrong, False), (viewer, True)):
            result = _object(self._graphql(ACCESS, {'input': {'playbackId': stream.playback_id,
                             'viewerToken': token, 'fireWebhook': False}}).get('testPlaybackAccess'))
            if (result.get('__typename') != 'PlaybackAccessDecision' or result.get('policyType') != 'jwt'
                    or result.get('allowed') is not expected):
                raise ProbeError('The FrameWorks playback test did not prove the stream-scoped policy.')

    def resolve_ingest(self, stream, raw):
        key = raw.get('streamKey')
        if raw.get('record') is not False or raw.get('ingestMode') != 'PUSH' or not isinstance(key, str) or not TOKEN.fullmatch(key):
            raise ProbeError('The synthetic stream did not prove recording-off WHIP readiness.')
        resolved = _object(self._graphql(INGEST, {'key': key}).get('resolveIngestEndpoint'))
        endpoint = _object(resolved.get('primary'))
        metadata = _object(resolved.get('metadata'))
        regional = self._us_shared and endpoint.get('clusterId') == US_CLUSTER
        if ((not regional and endpoint.get('clusterId') != self.config.cluster_id)
                or metadata.get('streamId') not in (stream.raw_id, stream.relay_id)
                or metadata.get('recordingEnabled') is not False):
            raise ProbeError('FrameWorks did not resolve the verified recording-off Free ingest route.')
        tenant = metadata.get('tenantId')
        if regional and tenant == '':
            # Public routing can redact ownership. Independently prove access to
            # the exact recording-off stream and its key on the verified tenant.
            owned = self.read_managed_stream(stream, with_key=True)
            self._assert_policy(owned, stream)
            if owned.get('streamKey') != key:
                raise ProbeError('The regional route could not verify the stream owner.')
        elif tenant != self.config.tenant_id:
            raise ProbeError('The ingest route belongs to a different tenant.')
        url = media_url(endpoint.get('whipUrl'), US_EDGE if regional else self.config.ingest_host)
        if regional:
            path = urlsplit(url).path
            if not re.fullmatch(r'/[A-Za-z0-9_-]{1,64}/webrtc/' + re.escape(key), path) or '?' in url:
                raise ProbeError('Unexpected regional WHIP path.')
        return url

    def resolve_playback(self, stream, viewer, *, protocol='HLS'):
        if protocol not in ('HLS', 'WHEP'):
            raise ProbeError('Unsupported playback protocol.')
        query = PLAYBACK if protocol == 'HLS' else PLAYBACK.replace('protocol: HLS', 'protocol: WHEP')
        resolved = self._graphql(query, {'id': stream.playback_id}, viewer=viewer).get('resolveViewerEndpoint')
        if resolved is None:
            return None
        resolved = _object(resolved)
        metadata = _object(resolved.get('metadata'))
        if metadata.get('contentId') != stream.playback_id:
            raise ProbeError('FrameWorks did not bind the viewer route to the synthetic stream.')
        if metadata.get('isLive') is not True:
            return None
        endpoint = _object(resolved.get('primary'))
        if str(endpoint.get('protocol', '')).upper() != protocol:
            raise ProbeError('FrameWorks did not return the requested viewer protocol.')
        url = endpoint.get('url')
        host = playback_host(self.config, url)
        if host == US_EDGE and host != self.config.playback_host and not self._us_shared:
            self.assert_free_route()
            if not self._us_shared:
                raise ProbeError('The regional viewer route is unavailable.')
        return media_url(url, host)

    def read_exact_stream(self, stream):
        result = self._graphql(READ_STREAM_IDENTITY, {'id': stream.relay_id}, allow_missing_stream=True)
        if 'stream' not in result:
            raise ProbeError('FrameWorks did not return the requested stream lookup.')
        raw = result['stream']
        if raw is not None and self.stream_type.from_provider(raw, stream.name) != stream:
            raise ProbeError('FrameWorks did not reconcile the exact synthetic stream.')
        return raw

    def verify_stream(self, stream):
        raw = self.read_managed_stream(stream)
        self._assert_policy(raw, stream)
        return _object(raw.get('ingest')).get('isLive') is True

    def read_managed_stream(self, stream, *, with_key=False, allow_missing=False):
        query = READ_STREAM.replace('streamId playbackId', 'streamId playbackId streamKey') if with_key else READ_STREAM
        result = self._graphql(query, {'id': stream.relay_id}, allow_missing_stream=allow_missing)
        if allow_missing and 'stream' in result and result['stream'] is None:
            return None
        raw = _object(result.get('stream'))
        count = _object(raw.get('recordings')).get('totalCount')
        if (self.stream_type.from_provider(raw, stream.name) != stream or raw.get('record') is not False
                or raw.get('ingestMode') != 'PUSH' or raw.get('pushTargets') != []
                or type(count) is not int or count != 0):
            raise ProbeError('FrameWorks did not verify the expected recording-off, relay-free stream.')
        return raw

    def find(self, name):
        if not self.stream_type.name_pattern.fullmatch(name):
            raise ProbeError('Invalid managed stream name.')
        result = _object(self._graphql(FIND_STREAM, {'name': name}).get('streamsConnection'))
        nodes = result.get('nodes')
        if not isinstance(nodes, list) or _object(result.get('pageInfo')).get('hasNextPage') is not False:
            raise ProbeError('FrameWorks could not reconcile the synthetic stream without ambiguity.')
        matching = [self.stream_type.from_provider(row, name) for row in nodes if _object(row).get('name') == name]
        if len(matching) > 1:
            raise ProbeError('More than one provider stream matched the synthetic lease.')
        return matching[0] if matching else None

    def delete(self, stream, *, after_pending=False):
        result = _object(self._graphql(DELETE_STREAM, {'id': stream.relay_id}).get('deleteStream'))
        # The provider's deletion lookup includes soft-deleted streams, unlike
        # stream(id). Only a repeat mutation for an acknowledged request can
        # return a final, exact missing-resource result after outbox cleanup.
        if (after_pending and result.get('__typename') == 'NotFoundError'
                and result.get('code') == 'NOT_FOUND' and result.get('resourceType') == 'Stream'
                and result.get('resourceId') in (stream.relay_id, stream.raw_id)):
            if self.read_exact_stream(stream) is None and self.find(stream.name) is None:
                return True
            raise ProbeError('FrameWorks returned conflicting deletion evidence.')
        if (result.get('__typename') != 'DeleteSuccess' or result.get('success') is not True
                or result.get('deletedId') not in (stream.relay_id, stream.raw_id)
                or type(result.get('pending')) is not bool):
            raise ProbeError('FrameWorks did not confirm synthetic stream deletion.')
        return not result['pending']
