"""Ziipa's FrameWorks Free, recording-off public broadcast provider."""
import asyncio
import os
import re
from urllib.parse import urlsplit
from uuid import UUID

from fastapi import HTTPException

import httpx

from frameworks_live import (US_EDGE, FrameWorks, FrameWorksRouteConfig, ProbeError,
                             Stream, media_url, playback_host, transport)


PROVIDER = 'frameworks'
ENV_PREFIX = 'ZIIPA_FRAMEWORKS_LIVE_'
CONCURRENT_FREE_LIMIT = 3
STREAM_KEY = re.compile(r'[A-Za-z0-9_-]{16,128}\Z')


class BroadcastStream(Stream):
    name_pattern = re.compile(r'ziipa-live-[0-9a-f]{32}\Z')


def broadcast_name(stream_id):
    return f'ziipa-live-{UUID(stream_id).hex}'


def route_config(*, cleanup=False):
    if not cleanup and os.environ.get(ENV_PREFIX + 'ENABLED') != '1':
        return None
    try:
        return FrameWorksRouteConfig(**FrameWorksRouteConfig.route_from_env(os.environ, ENV_PREFIX))
    except ProbeError:
        return None


class FrameWorksBroadcasts(FrameWorks):
    stream_type = BroadcastStream

    def _assert_policy(self, raw, stream):
        # FrameWorks documents null as default public access. This is only
        # allowed after the Ziipa owner has explicitly chosen a public stream.
        policy = raw.get('playbackPolicy')
        if ('playbackPolicy' not in raw or
                policy is not None and (not isinstance(policy, dict) or policy.get('type') != 'PUBLIC')):
            raise ProbeError('FrameWorks did not confirm public playback policy.')

    def prepare(self, name):
        return self.create(name)[0]

    def owner_ingest(self, stream):
        self.assert_free_route()
        raw = self.read_managed_stream(stream, with_key=True)
        self._assert_policy(raw, stream)
        key = raw.get('streamKey')
        if not isinstance(key, str) or not STREAM_KEY.fullmatch(key):
            raise ProbeError('FrameWorks returned an invalid WHIP credential.')
        endpoint = self.resolve_ingest(stream, raw)
        parsed = urlsplit(endpoint)
        regional = (parsed.hostname == US_EDGE and self._us_shared and
                    re.fullmatch(r'/[A-Za-z0-9_-]{1,64}/webrtc/' + re.escape(key), parsed.path))
        if (not regional and parsed.path != '/webrtc/' + key) or parsed.query:
            raise ProbeError('FrameWorks returned an unsupported WHIP URL.')
        return endpoint, key

    def viewer_playback(self, stream):
        raw = self.read_managed_stream(stream, allow_missing=True)
        if raw is None:
            return False, None
        self._assert_policy(raw, stream)
        ingest = raw.get('ingest')
        if not isinstance(ingest, dict) or type(ingest.get('isLive')) is not bool:
            raise ProbeError('FrameWorks did not confirm current ingest status.')
        if not ingest['isLive']:
            return True, None
        url = self.resolve_playback(stream, None)
        return True, self.public_hls_url(url) if url is not None else None

    def public_hls_url(self, value):
        url = media_url(value, playback_host(self.config, value))
        parsed = urlsplit(url)
        if (len(url) > 1000 or parsed.query or '%' in url or '..' in parsed.path
                or not parsed.path.endswith('.m3u8')):
            raise ProbeError('FrameWorks returned an unsupported public HLS URL.')
        return url

    def assert_edge_closed(self, url):
        url = self.public_hls_url(url)
        try:
            # Query the exact previously public manifest without forwarding
            # provider credentials or following any redirect.
            with self.client.stream('GET', url,
                                    headers={'Accept': 'application/vnd.apple.mpegurl'}) as response:
                if response.status_code in (403, 404, 410):
                    return
        except httpx.HTTPError:
            pass
        raise ProbeError('FrameWorks has not confirmed that the former public playback URL is closed.')

    def close(self, name, stream, previous_url=None):
        if stream is None:
            stream = self.find(name)
            if stream is None:
                # A lost create response is not definitive evidence that write
                # never reached the provider. Leave this reservation available
                # for later provider reconciliation.
                raise ProbeError('FrameWorks provisioning has not been reconciled.')
        # Verify exact identity, recording off, empty recordings, and no
        # external push targets before invoking the provider's deletion API.
        if self.read_managed_stream(stream, allow_missing=True) is not None:
            if not self.delete(stream) or self.read_exact_stream(stream) is not None:
                raise ProbeError('FrameWorks has not confirmed stream removal.')
        if previous_url is not None:
            self.assert_edge_closed(previous_url)


async def call(method, *args, cleanup=False):
    route = route_config(cleanup=cleanup)
    if route is None:
        raise HTTPException(503, 'The FrameWorks broadcast gateway is unavailable.')

    def invoke():
        with transport() as client:
            return getattr(FrameWorksBroadcasts(route, client), method)(*args)

    try:
        return await asyncio.to_thread(invoke)
    except ProbeError:
        raise HTTPException(502, 'FrameWorks could not verify this broadcast operation. Please retry or end the broadcast.') from None
