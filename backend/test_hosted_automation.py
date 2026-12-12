"""No external services, queues or credentials."""
import asyncio
from datetime import datetime, timezone
import threading

from fastapi import FastAPI
from fastapi.testclient import TestClient
import httpx
import pytest

import hosted_automation as hosted

KEY = 'a' * 48
NOW = 1800000000


def test_clock_signature_direction_replay_and_expiry(monkeypatch):
    monkeypatch.setattr(hosted.time, 'time', lambda: NOW)
    alarm = hosted.Alarm(KEY)
    app = FastAPI()
    app.include_router(hosted.router)
    def headers(stamp=NOW, action='wake'):
        return {'X-Ziipa-Time': str(stamp),
                'X-Ziipa-Signature': hosted.signature(KEY, action, stamp, 0)}
    with TestClient(app) as client:
        wake = '/internal/automation/wake'
        assert client.post(wake, headers=headers()).status_code == 404
        app.state.automation_alarm = alarm
        for unsafe in ({}, headers(NOW-121), headers(NOW+121), headers(action='arm')):
            assert client.post(wake, headers=unsafe).status_code == 404
        assert client.post(wake, headers=headers(NOW-1)).status_code == 503
        alarm.ready.set()
        assert client.post(wake, headers=headers()).status_code == 204
        assert client.post(wake, headers=headers()).status_code == 404
        assert client.get(wake, headers=headers()).status_code == 405


def test_arm_contains_no_account_content_and_cannot_redirect(monkeypatch):
    monkeypatch.setattr(hosted.time, 'time', lambda: NOW)
    calls = []
    def send(client, url, headers):
        assert not client.trust_env and not client.follow_redirects
        assert url == 'https://ziipa-automation.pbgc2017.workers.dev/arm'
        deadline = int(headers['X-Ziipa-Due'])
        assert headers == {'X-Ziipa-Time': str(NOW), 'X-Ziipa-Due': str(deadline),
                           'X-Ziipa-Signature': hosted.signature(KEY, 'arm', NOW, deadline)}
        calls.append(deadline)
        return httpx.Response(204 if len(calls) <= 3 else 302)
    monkeypatch.setattr(httpx.Client, 'post', send)
    with pytest.raises(ValueError):
        hosted.Alarm('short')
    alarm = hosted.Alarm(KEY)
    for offset in (-500, 270, 6000):
        alarm.arm(datetime.fromtimestamp(NOW + offset, timezone.utc))
    assert calls == [NOW+60, NOW+270, NOW+3600] and alarm.ready.is_set()
    with pytest.raises(RuntimeError):
        alarm.arm(None)
    assert not alarm.ready.is_set()


def test_hosted_roles_are_opt_in_and_stop_together(monkeypatch):
    import agent_api
    import agent_worker
    import app as service
    import assistant_api
    import media_workflows
    import render_migrate
    import workflow_worker
    app = FastAPI()
    started, stopped = [], []
    both = threading.Event()
    def run(name, stop):
        started.append(name)
        if len(started) == 2:
            both.set()
        stop.wait(3)
        stopped.append(name)
    monkeypatch.setattr(service.settings, 'environment', 'production')
    monkeypatch.setattr(service.settings, 'redis_url', 'rediss://example.invalid')
    monkeypatch.setattr(service, 'engine', type('Pg', (), {'dialect': type('Dialect', (), {'name': 'postgresql'})}))
    monkeypatch.setattr(service.cache, 'ping', lambda: True)
    monkeypatch.setattr(render_migrate, 'ensure_schema_ready', lambda: None)
    monkeypatch.setattr(hosted.Alarm, 'arm', lambda self, due: self.ready.set())
    monkeypatch.setattr(media_workflows.config, 'enabled', True)
    monkeypatch.setattr(agent_api.config, 'enabled', True)
    monkeypatch.setattr(assistant_api.config, 'local_ai_enabled', True)
    monkeypatch.setattr(assistant_api.config, 'inference_url', 'https://inference.ziipa.com')
    monkeypatch.setattr(agent_worker, 'run_worker', lambda stop: run('agent', stop))
    monkeypatch.setattr(workflow_worker, 'run_worker', lambda stop, notify_due: run('workflows', stop))
    async def exercise():
        monkeypatch.delenv('ZIIPA_HOSTED_AUTOMATION', raising=False)
        async with hosted.automation(app):
            assert not started
        monkeypatch.setenv('ZIIPA_HOSTED_AUTOMATION', 'true')
        monkeypatch.setenv('ZIIPA_ALARM_SECRET', KEY)
        async with hosted.automation(app):
            assert await asyncio.to_thread(both.wait, 2)
            assert app.state.automation_alarm.ready.is_set()
        assert sorted(stopped) == ['agent', 'workflows']
        assert app.state.automation_alarm is None
    asyncio.run(exercise())
