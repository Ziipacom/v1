"""Optional shared API host for lightweight schedules and private agent steps.

A single Cloudflare alarm requests a database scan. It never receives user
content, job IDs, database credentials or access to an arbitrary operation.
The normal dispatchers own leases, consent, target validation and receipts.
"""
import asyncio
from contextlib import asynccontextmanager
import hashlib
import hmac
import logging
import os
import re
import threading
import time

import httpx
from fastapi import APIRouter, HTTPException, Request, Response

router = APIRouter()
ORIGIN = 'https://ziipa-automation.pbgc2017.workers.dev'
MAX_DELAY = 3600
MAX_SKEW = 120


def signature(secret, operation, stamp, deadline):
    payload = f'ziipa-automation-v1\n{operation}\n{stamp}\n{deadline}'.encode()
    return hmac.new(secret.encode(), payload, hashlib.sha256).hexdigest()


class Alarm:
    def __init__(self, secret):
        if not re.fullmatch(r'[A-Za-z0-9_-]{43,128}', secret):
            raise ValueError('Configure an independent automation key.')
        self._key = secret
        self._lock = threading.Lock()
        self._last_seen = 0
        self.ready = threading.Event()

    def arm(self, due):
        now = int(time.time())
        deadline = now + MAX_DELAY if due is None else max(now + 60, min(now + MAX_DELAY, int(due.timestamp())))
        headers = {'X-Ziipa-Time': str(now), 'X-Ziipa-Due': str(deadline),
                   'X-Ziipa-Signature': signature(self._key, 'arm', now, deadline)}
        try:
            with httpx.Client(timeout=5, trust_env=False, follow_redirects=False) as client:
                result = client.post(ORIGIN + '/arm', headers=headers)
                if result.status_code == 204:
                    self.ready.set()
                    return
        except httpx.HTTPError:
            pass
        self.ready.clear()
        raise RuntimeError('Cloud scheduler did not acknowledge the next wake-up.')

    def accept(self, stamp, proof):
        if (not re.fullmatch(r'[0-9]{10}', stamp) or abs(int(time.time()) - int(stamp)) > MAX_SKEW
                or not re.fullmatch(r'[a-f0-9]{64}', proof)
                or not hmac.compare_digest(signature(self._key, 'wake', stamp, 0), proof)):
            return False
        with self._lock:
            if int(stamp) <= self._last_seen:
                return False
            self._last_seen = int(stamp)
            return True


@router.post('/internal/automation/wake', include_in_schema=False)
def wake(request: Request):
    alarm = getattr(request.app.state, 'automation_alarm', None)
    if alarm is None or not alarm.accept(request.headers.get('x-ziipa-time', ''),
                                          request.headers.get('x-ziipa-signature', '')):
        raise HTTPException(404)
    # Never dispatch based on caller data. Startup scans durable deadlines
    # and an already running dispatcher checks them at its usual cadence.
    if not alarm.ready.is_set():
        raise HTTPException(503)
    return Response(status_code=204)


@asynccontextmanager
async def automation(app):
    if os.getenv('ZIIPA_HOSTED_AUTOMATION') != 'true':
        yield
        return
    import agent_api
    import agent_worker
    import media_workflows
    import workflow_worker
    from app import cache, engine, settings
    from render_migrate import ensure_schema_ready
    if (settings.environment != 'production' or not media_workflows.config.enabled
            or engine.dialect.name != 'postgresql' or not settings.redis_url.startswith('rediss://')):
        raise RuntimeError('Hosted automation needs the production queue and TLS Redis.')
    alarm = Alarm(os.getenv('ZIIPA_ALARM_SECRET', ''))
    stop = threading.Event()
    threads = [threading.Thread(name='ziipa-workflow', daemon=True, target=workflow_worker.run_worker,
                                args=(stop,), kwargs={'notify_due': alarm.arm})]
    if agent_api.config.enabled:
        import assistant_api
        if not assistant_api.config.local_ai_enabled or not assistant_api.config.inference_url.startswith('https://'):
            raise RuntimeError('Hosted agent needs a configured HTTPS inference service.')
        threads.append(threading.Thread(name='ziipa-agent', daemon=True, target=agent_worker.run_worker, args=(stop,)))
    def supervise():
        # An unavailable alarm must not take down sign-in or other API routes.
        # No readiness is advertised before the queue and alarm are verified.
        while not stop.is_set():
            try:
                ensure_schema_ready()
                cache.ping()
                alarm.arm(None)
            except Exception:
                logging.getLogger(__name__).warning('Hosted automation startup deferred')
                stop.wait(60)
                continue
            for worker in threads:
                if not stop.is_set():
                    worker.start()
            return

    app.state.automation_alarm = alarm
    supervisor = threading.Thread(name='ziipa-start-automation', daemon=True, target=supervise)
    supervisor.start()
    try:
        yield
    finally:
        app.state.automation_alarm = None
        stop.set()
        await asyncio.to_thread(supervisor.join, 5)
        await asyncio.gather(*(asyncio.to_thread(worker.join, 10) for worker in threads if worker.is_alive()))
