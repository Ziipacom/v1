"""Opt-in serial export queue on an existing Linux API allocation.

Runs only while the service is awake. Database leases survive restarts.
No keepalive traffic, dedicated hosting, storage copies or new credentials.
"""
import asyncio
from contextlib import asynccontextmanager
import logging
from pathlib import Path
import threading

MiB = 1024 * 1024
CGROUP = Path('/sys/fs/cgroup')
PRLIMIT = Path('/usr/bin/prlimit')


def check_headroom(pid=None):
    """Keep space for the API. Count anonymous and kernel pages, not clean file cache."""
    if pid is not None:
        try:
            status = Path(f'/proc/{pid}/status').read_text()
        except (FileNotFoundError, ProcessLookupError):
            return
        for line in status.splitlines():
            if line.startswith('RssAnon:') and int(line.split()[1]) > 300 * 1024:
                raise RuntimeError('Video decoding exceeds shared memory budget.')
    if (CGROUP / 'memory.stat').is_file():
        stats = dict(line.split() for line in (CGROUP / 'memory.stat').read_text().splitlines())
        limit = (CGROUP / 'memory.max').read_text().strip()
        budget = 512 * MiB if limit == 'max' else min(int(limit), 512 * MiB)
        used = sum(int(stats.get(field, 0)) for field in ('anon', 'shmem', 'kernel'))
        if used + 72 * MiB > budget:
            raise RuntimeError('Shared host needs memory for interactive requests.')


def bounded_command(command, max_output):
    check_headroom()
    return [str(PRLIMIT), '--as=1073741824', f'--fsize={max_output + MiB}',
            '--nofile=64', '--', *command]


def supervise(stop, wake):
    from render_worker import (validate_hosted_settings, runtime_paths, ensure_schema_ready,
                               run_worker, cache)
    while not stop.is_set():
        try:
            if not PRLIMIT.is_file() or not Path('/proc/self/status').is_file():
                raise RuntimeError('Linux process controls unavailable.')
            check_headroom()
            runtime_paths()
            ensure_schema_ready()
            validate_hosted_settings()
            cache.ping()
            run_worker(stop, wake=wake)
        except Exception as exc:
            # Never include provider errors, object names or database addresses.
            logging.getLogger(__name__).warning('Export queue deferred (%s)', type(exc).__name__)
            stop.wait(60)


@asynccontextmanager
async def rendering():
    from render_services import config, LOCAL_WAKE
    if not config.enabled or not config.hosted:
        yield
        return
    stop = threading.Event()
    thread = threading.Thread(name='ziipa-render', target=supervise, args=(stop, LOCAL_WAKE), daemon=True)
    thread.start()
    try:
        yield
    finally:
        stop.set()
        LOCAL_WAKE.set()
        await asyncio.to_thread(thread.join, 12)
