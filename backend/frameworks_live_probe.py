"""Operator-only FrameWorks probe using synthetic media because previews have separate access rules."""
import argparse
from contextlib import contextmanager
from dataclasses import asdict
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import hashlib
import json
import os
from pathlib import Path
import shutil
import subprocess
from threading import Lock, Thread
import time
from urllib.parse import parse_qsl, urlencode, urljoin, urlsplit, urlunsplit
from uuid import uuid4

import httpx

from frameworks_live import FrameWorks, FrameWorksConfig, ProbeError, Stream, media_url, playback_host, transport


MAX_MANIFEST = 96 * 1024
MAX_SEGMENT = 4 * 1024 * 1024
MAX_SDP = 64 * 1024
DENIED = {401, 403, 404, 410}
PROBE_SECONDS = 45


@contextmanager
def _locked(directory):
    directory.mkdir(mode=0o700, parents=True, exist_ok=True)
    with (directory / 'frameworks-probe.lock').open('a+b') as lock:
        if os.name == 'nt':
            import msvcrt
            lock.seek(0, os.SEEK_END)
            if lock.tell() == 0:
                lock.write(b'0')
                lock.flush()
            lock.seek(0)
            try:
                msvcrt.locking(lock.fileno(), msvcrt.LK_NBLCK, 1)
            except OSError:
                raise ProbeError('Another operator already holds the local probe lease.') from None
        else:
            import fcntl
            try:
                fcntl.flock(lock.fileno(), fcntl.LOCK_EX | fcntl.LOCK_NB)
            except OSError:
                raise ProbeError('Another operator already holds the local probe lease.') from None
        yield directory / 'frameworks-probe.json'


def _save(path, state):
    temp = path.with_name('.frameworks-probe-' + uuid4().hex)
    try:
        with temp.open('x', encoding='utf-8') as output:
            json.dump(state, output)
            output.flush()
            os.fsync(output.fileno())
        os.replace(temp, path)
    finally:
        temp.unlink(missing_ok=True)


def _bounded(response, limit):
    data = bytearray()
    for chunk in response.iter_bytes(chunk_size=8192):
        data.extend(chunk)
        if len(data) > limit:
            raise ProbeError('The provider returned an oversized media response.')
    return bytes(data)


class _WhipProxy(ThreadingHTTPServer):
    # The loopback server never terminates WebRTC. It passes a single SDP offer
    # to the approved ingress host, keeping the remote URL out of child argv.
    def __init__(self, remote, host):
        super().__init__(('127.0.0.1', 0), _WhipHandler)
        self.path = '/' + uuid4().hex
        self.remote = media_url(remote, host)
        self.host = host
        self.resource = None
        self.offer = Lock()
        self.failed = False
        self.client = transport()

    @property
    def local_url(self):
        return f'http://127.0.0.1:{self.server_port}' + self.path

    def server_close(self):
        super().server_close()
        self.client.close()


class _WhipHandler(BaseHTTPRequestHandler):
    def log_message(self, *_):
        pass  # Neither provider URLs nor SDP belong in operator logs.

    def setup(self):
        super().setup()
        self.connection.settimeout(4)

    def do_POST(self):
        state = self.server
        if self.path != state.path or not state.offer.acquire(blocking=False):
            self.send_error(404)
            return
        try:
            size = int(self.headers.get('Content-Length', '0'))
            if not 0 < size <= MAX_SDP or self.headers.get_content_type() != 'application/sdp':
                raise ProbeError('Invalid synthetic WHIP offer.')
            body = self.rfile.read(size)
            if len(body) != size:
                raise ProbeError('Incomplete synthetic WHIP offer.')
            with state.client.stream('POST', state.remote, content=body,
                                     headers={'Content-Type': 'application/sdp'}) as response:
                if (response.status_code != 201 or not response.headers.get('Location')
                        or not response.headers.get('Content-Type', '').lower().startswith('application/sdp')):
                    raise ProbeError('The Free ingest route did not accept the WHIP offer.')
                state.resource = media_url(urljoin(state.remote, response.headers['Location']), state.host)
                answer = _bounded(response, MAX_SDP)
            self.send_response(201)
            self.send_header('Content-Type', 'application/sdp')
            self.send_header('Location', state.local_url + '/session')
            self.send_header('Content-Length', str(len(answer)))
            self.end_headers()
            self.wfile.write(answer)
        except (httpx.HTTPError, OSError, ValueError, ProbeError):
            state.failed = True
            self.send_error(502)

    def do_DELETE(self):
        state = self.server
        if self.path != state.path + '/session' or state.resource is None:
            self.send_error(404)
            return
        try:
            with state.client.stream('DELETE', state.resource) as response:
                success = response.status_code in {200, 202, 204, 404, 410}
        except httpx.HTTPError:
            success = False
        if success:
            self.send_response(204)
            self.end_headers()
        else:
            state.failed = True
            self.send_error(502)


def _media_get(client, url, host, max_bytes):
    # Do not let an earlier signed playback session authenticate a denial check.
    # A raw Request leaves out the client's cookie jar, headers and default query.
    request = httpx.Request('GET', media_url(url, host), headers={'Cache-Control': 'no-store'})
    response = client.send(request, stream=True, auth=None, follow_redirects=False)
    try:
        return response.status_code, _bounded(response, max_bytes) if response.status_code == 200 else b''
    finally:
        response.close()


def _with_auth(url, viewer):
    parts = urlsplit(url)
    params = [(key, value) for key, value in parse_qsl(parts.query, keep_blank_values=True)
              if key not in ('fwjwt', 'jwt', 'tkn')]
    params.append(('fwjwt', viewer))
    return urlunsplit(parts._replace(query=urlencode(params)))


def _private_media(client, url, host, wrong, max_bytes):
    unsigned = urlunsplit(urlsplit(url)._replace(query=''))
    if _media_get(client, unsigned, host, max_bytes)[0] not in DENIED:
        raise ProbeError('Actual synthetic playback was accessible without a signed viewer token.')
    if _media_get(client, _with_auth(unsigned, wrong), host, max_bytes)[0] not in DENIED:
        raise ProbeError('Actual synthetic playback accepted a token for another stream.')


def _manifest(client, url, host, viewer, wrong):
    authorized = _with_auth(url, viewer)
    status, body = _media_get(client, authorized, host, MAX_MANIFEST)
    if status == 404:
        return None
    if status != 200:
        raise ProbeError('The authorized synthetic manifest request did not succeed.')
    _private_media(client, url, host, wrong, MAX_MANIFEST)
    try:
        lines = body.decode('utf-8').splitlines()
    except UnicodeError:
        raise ProbeError('The Free viewer route did not return a valid HLS manifest.') from None
    if not lines or lines[0] != '#EXTM3U':
        raise ProbeError('The Free viewer route did not return a valid HLS manifest.')
    return [line for line in lines if line and not line.startswith('#')]


def _segment(client, url, host, viewer, wrong):
    lines = _manifest(client, url, host, viewer, wrong)
    if not lines:
        return None
    first = media_url(urljoin(url, lines[0]), host)
    if urlsplit(first).path.lower().endswith('.m3u8'):
        url = first
        lines = _manifest(client, first, host, viewer, wrong)
        if not lines:
            return None
    segment = _with_auth(media_url(urljoin(url, lines[-1]), host), viewer)
    if not urlsplit(segment).path.lower().endswith('.ts'):
        raise ProbeError('The synthetic decoder needs an HLS MPEG-TS segment.')
    status, body = _media_get(client, segment, host, MAX_SEGMENT)
    if status == 404:
        return None  # A live window can move between manifest and segment.
    if status != 200 or not body:
        raise ProbeError('The authorized synthetic media request did not succeed.')
    _private_media(client, segment, host, wrong, MAX_SEGMENT)
    # An open segment can disappear between reads as the HLS live window moves.
    # Verify the same authorized segment still exists after the unsigned denial.
    if _media_get(client, segment, host, MAX_SEGMENT)[0] != 200:
        return None
    return body


def _ffmpeg_env():
    return {key: value for key, value in os.environ.items() if not key.upper().startswith('ZIIPA_FRAMEWORKS_')}


def _decode(ffmpeg, segment):
    base = [ffmpeg, '-hide_banner', '-loglevel', 'error', '-protocol_whitelist', 'pipe',
            '-f', 'mpegts', '-i', 'pipe:0']
    video = subprocess.run(base + ['-map', '0:v:0', '-frames:v', '2', '-vf', 'scale=32:18',
                           '-pix_fmt', 'rgb24', '-f', 'rawvideo', 'pipe:1'], input=segment,
                           stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, timeout=6, check=False,
                           env=_ffmpeg_env())
    audio = subprocess.run(base + ['-map', '0:a:0', '-ac', '1', '-ar', '8000', '-t', '0.25',
                           '-f', 's16le', 'pipe:1'], input=segment, stdout=subprocess.PIPE,
                           stderr=subprocess.DEVNULL, timeout=6, check=False, env=_ffmpeg_env())
    frame = 32 * 18 * 3
    return (video.returncode == audio.returncode == 0 and len(video.stdout) == frame * 2
            and video.stdout[:frame] != video.stdout[frame:] and len(audio.stdout) >= 1600
            and max(abs(int.from_bytes(audio.stdout[i:i+2], 'little', signed=True))
                    for i in range(0, len(audio.stdout), 2)) > 256)


@contextmanager
def _publisher(ffmpeg, remote, host):
    with _WhipProxy(remote, host) as proxy:
        server = Thread(target=proxy.serve_forever, daemon=True)
        server.start()
        try:
            cmd = [ffmpeg, '-hide_banner', '-loglevel', 'error', '-nostdin',
                   '-re', '-f', 'lavfi', '-i', 'testsrc2=size=640x360:rate=24',
                   '-re', '-f', 'lavfi', '-i', 'sine=frequency=880:sample_rate=48000',
                   '-t', str(PROBE_SECONDS), '-c:v', 'libx264', '-preset', 'ultrafast',
                   '-profile:v', 'baseline', '-pix_fmt', 'yuv420p', '-bf', '0', '-g', '24',
                   '-c:a', 'libopus', '-ar', '48000', '-ac', '2', '-f', 'whip',
                   '-handshake_timeout', '6500', proxy.local_url]
            # The loopback URL has no FrameWorks credential in it.
            with subprocess.Popen(cmd, stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL,
                                  stderr=subprocess.DEVNULL, env=_ffmpeg_env()) as process:
                try:
                    yield proxy, process
                finally:
                    if process.poll() is None:
                        process.terminate()
                        try:
                            process.wait(timeout=4)
                        except subprocess.TimeoutExpired:
                            process.kill()
                            process.wait(timeout=4)
        finally:
            proxy.shutdown()
            server.join(timeout=2)


def _cleanup(provider, lease, state):
    if state.get('tenant') != provider.config.tenant_id:
        raise ProbeError('The local synthetic lease belongs to a different FrameWorks tenant.')
    if 'stream' not in state:
        stream = provider.find(state.get('name', ''))
        if stream is None:
            raise ProbeError('The provider did not reconcile the exact synthetic stream. Keep the local lease.')
        state['stream'] = asdict(stream)
        _save(lease, state)
    stream = Stream(**state['stream'])
    if state.get('name') != stream.name:
        raise ProbeError('The local synthetic lease has inconsistent stream identity.')
    if state.get('deleted') is not True:
        if state.get('delete_attempted') is True or provider.read_exact_stream(stream) is not None:
            # A pending deletion hides the stream before provider cleanup finishes.
            # Journal the attempt before the mutation so a retry needs a final receipt.
            if state.get('delete_attempted') is not True:
                state['delete_attempted'] = True
                _save(lease, state)
            # A different API principal can also get NOT_FOUND. Bind the
            # accepted mutation to the same tenant and high-entropy API token.
            scope = hashlib.sha256(provider.config.api_token.get_secret_value().encode()).hexdigest()
            if 'pending_scope' in state and state['pending_scope'] != scope:
                raise ProbeError('FrameWorks did not confirm cleanup with the original credential.')
            retry = state.get('pending_scope') == scope
            if not provider.delete(stream, after_pending=retry):
                state['pending_scope'] = scope
                _save(lease, state)
                raise ProbeError('FrameWorks has not completed synthetic stream deletion. Retry cleanup.')
        elif provider.find(stream.name) is not None:
            raise ProbeError('FrameWorks returned inconsistent synthetic stream lookup results.')
        state['deleted'] = True
        _save(lease, state)
    if 'playback' in state:
        viewer = provider.viewer_token(stream.playback_id)
        status, _ = _media_get(provider.client, _with_auth(state['playback'], viewer),
                               playback_host(provider.config, state['playback']), MAX_MANIFEST)
        if status not in DENIED:
            raise ProbeError('Deletion was accepted but the previous viewer route was not verified closed.')
    lease.unlink()


def run_probe(provider, lease, ffmpeg):
    if lease.exists():
        raise ProbeError('A synthetic stream may still exist. Reconcile the saved local lease before starting another.')
    provider.assert_free_route()
    state = {'name': 'ziipa-synthetic-' + uuid4().hex, 'tenant': provider.config.tenant_id}
    _save(lease, state)  # Journal before the non-idempotent provider create.
    failure = None
    try:
        stream, raw = provider.create(state['name'])
        state['stream'] = asdict(stream)
        _save(lease, state)
        provider.configure_playback(stream)
        viewer = provider.viewer_token(stream.playback_id)
        wrong = provider.viewer_token(uuid4().hex)
        provider.assert_playback_access(stream, viewer, wrong)
        if provider.verify_stream(stream):
            raise ProbeError('The synthetic stream already had an active publisher.')
        remote = provider.resolve_ingest(stream, raw)
        with _publisher(ffmpeg, remote, urlsplit(remote).hostname) as (proxy, process):
            deadline = time.monotonic() + PROBE_SECONDS
            while time.monotonic() < deadline and process.poll() is None and not proxy.failed:
                if provider.verify_stream(stream):
                    url = provider.resolve_playback(stream, viewer)
                    if url:
                        # Only the query-free HLS endpoint is journaled. Each
                        # read begins without a prior viewer session or token.
                        url = urlunsplit(urlsplit(url)._replace(query=''))
                        state['playback'] = url
                        _save(lease, state)
                        body = _segment(provider.client, url, playback_host(provider.config, url), viewer, wrong)
                        if body and _decode(ffmpeg, body) and provider.verify_stream(stream):
                            return
                time.sleep(1)
        raise ProbeError('The bounded stream did not verify changing video and decoded audio.')
    except ProbeError as exc:
        failure = exc
        raise
    finally:
        try:
            _cleanup(provider, lease, state)
        except ProbeError as cleanup_error:
            # Keep the primary failure visible even when the outbox is slow.
            # Only ProbeError messages are sanitized for operator output.
            if failure is not None:
                raise ProbeError(f'{failure} {cleanup_error}') from None
            raise


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__, epilog=(
        'Set ZIIPA_FRAMEWORKS_SYNTHETIC_ENABLED=1 plus ZIIPA_FRAMEWORKS_ variables '
        'API_TOKEN, TENANT_ID, OFFICIAL_CLUSTER_ID, INGEST_HOST, PLAYBACK_HOST, '
        'PLAYBACK_KID and PLAYBACK_PEM in an operator-only environment. '
        'Use one dedicated tenant and one persistent local journal per probe runner.'))
    parser.add_argument('action', choices=('check', 'run', 'cleanup'))
    parser.add_argument('--journal-directory', type=Path, required=True,
                        help='Persistent operator-only state. Use the same directory for run and cleanup.')
    args = parser.parse_args(argv)
    try:
        config = FrameWorksConfig.from_env()
        with transport() as client, _locked(args.journal_directory) as lease:
            provider = FrameWorks(config, client)
            if args.action == 'check':
                provider.assert_free_route()
                print('Verified the configured Free plan and official shared route. Media has not been tested.')
            elif args.action == 'cleanup':
                _cleanup(provider, lease, json.loads(lease.read_text(encoding='utf-8')))
                print('FrameWorks confirmed the saved synthetic stream was deleted.')
            else:
                ffmpeg = shutil.which('ffmpeg')
                if not ffmpeg:
                    raise ProbeError('The FFmpeg WHIP muxer is required for this synthetic test.')
                muxer = subprocess.run([ffmpeg, '-hide_banner', '-h', 'muxer=whip'],
                                       capture_output=True, timeout=5, check=False, env=_ffmpeg_env())
                if muxer.returncode or b'Muxer whip' not in muxer.stdout + muxer.stderr:
                    raise ProbeError('This FFmpeg build does not support WHIP.')
                run_probe(provider, lease, ffmpeg)
                print('Verified synthetic HLS video and audio, denied unauthorized playback, and confirmed stream deletion.')
    except ProbeError as exc:
        print(str(exc))
        return 1
    except (OSError, ValueError, TypeError, subprocess.SubprocessError, httpx.HTTPError):
        print('The synthetic test could not complete. Preserve the local lease and check that cleanup completed.')
        return 1
    return 0


if __name__ == '__main__':
    raise SystemExit(main())
