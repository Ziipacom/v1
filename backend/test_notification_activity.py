"""Real authenticated notification/source routes, synthetic stores and no sends."""
from datetime import datetime, timedelta, timezone
from types import SimpleNamespace
import uuid

from fastapi import Depends, HTTPException, Request
from fastapi.testclient import TestClient
import pytest
from sqlalchemy import create_engine, func, select
from sqlalchemy.orm import sessionmaker
from sqlalchemy.pool import StaticPool

import app as main
import activity_services as activity
import admin_services as admin
import creator
import notification_services as notifications
import notification_worker
from inbox_api import InboxMessage


@pytest.fixture
def h(monkeypatch):
    engine = create_engine('sqlite://', poolclass=StaticPool, connect_args={'check_same_thread': False})
    main.Base.metadata.create_all(engine)
    factory = sessionmaker(engine)
    with factory() as session:
        users = [main.User(name=name, email=f'{name}@example.test', password_hash='synthetic')
                 for name in ('sender', 'recipient', 'owner', 'moderator', 'unrelated')]
        session.add_all(users); session.flush()
        ids = [user.id for user in users]
        session.add(admin.AdminOwner(id=1, user_id=ids[2]))
        session.add(admin.AdminUserState(user_id=ids[3], role='moderator', status='active'))
        session.commit()
    def database():
        with factory() as session:
            yield session
    def auth(request: Request, session=Depends(main.db)):
        user = session.get(main.User, int(request.headers.get('x-test-user', '0')))
        if not user:
            raise HTTPException(401, 'Sign in')
        admin.enforce_account_active(session, user)
        return user
    monkeypatch.setattr(main.app, 'dependency_overrides', {main.db: database, main.current_user: auth, main.guard: lambda: None})
    monkeypatch.setattr(notifications.config, 'enabled', False)
    import media_workflows
    monkeypatch.setattr(media_workflows, 'notify_workflows', lambda *args, **kwargs: None)
    monkeypatch.setattr(notification_worker, 'send_expo', lambda *args: pytest.fail('No external send permitted'))
    client = TestClient(main.app)
    result = SimpleNamespace(factory=factory, users=ids, client=client)
    result.headers = lambda index: {'x-test-user': str(ids[index])}
    result.get = lambda index: client.get('/api/notifications/activity', headers=result.headers(index))
    result.message = lambda actor=0, peer=1, request_id=None: client.post(f'/api/inbox/conversations/{ids[peer]}',
        json={'body': 'PRIVATE message body 🔒', 'request_id': request_id or str(uuid.uuid4())}, headers=result.headers(actor))
    result.feedback = lambda actor=0, request_id=None: client.post('/api/inbox/feedback',
        json={'kind': 'bug', 'body': 'PRIVATE feedback body', 'request_id': request_id or str(uuid.uuid4())}, headers=result.headers(actor))
    try:
        yield result
    finally:
        client.close(); engine.dispose()


def test_inbound_message_activity_is_durable_without_devices_and_request_idempotent(h):
    request_id = str(uuid.uuid4())
    first = h.message(request_id=request_id)
    assert first.status_code == 201
    assert h.message(request_id=request_id).status_code == 200
    rows = h.get(1).json()
    assert len(rows) == 1 and rows[0]['kind'] == 'message' and rows[0]['peer_id'] == h.users[0]
    assert rows[0]['opened_at'] is None
    assert set(rows[0]) == {'id', 'kind', 'peer_id', 'created_at', 'opened_at'}
    assert 'PRIVATE' not in str(rows)
    assert h.get(0).json() == [] and h.get(4).json() == []
    with h.factory() as session:
        assert session.scalar(select(func.count()).select_from(notifications.NotificationDelivery)) == 0
        assert session.scalar(select(func.count()).select_from(notifications.NotificationActivity)) == 1
    assert h.client.get('/api/notifications/activity').status_code == 401
    assert h.get(1).headers['cache-control'] == 'private, no-store'


def test_activity_open_is_owner_only_idempotent_and_conversation_read_clears_badge(h):
    message = h.message().json()
    row = h.get(1).json()[0]
    path = f"/api/notifications/activity/{row['id']}/opened"
    assert h.client.post(path, json={}, headers=h.headers(4)).status_code == 404
    first = h.client.post(path, json={}, headers=h.headers(1)).json()
    assert first['opened_at']
    assert h.client.post(path, json={}, headers=h.headers(1)).json()['opened_at'] == first['opened_at']
    second = h.message().json()
    path = f'/api/inbox/conversations/{h.users[0]}/read'
    assert h.client.post(path, json={'through_id': second['id']}, headers=h.headers(1)).status_code == 200
    assert all(row['opened_at'] for row in h.get(1).json())


@pytest.mark.parametrize('blocker', [0, 1])
def test_blocks_hide_message_activity_and_prevent_mark_open(h, blocker):
    h.message(); row = h.get(1).json()[0]
    with h.factory() as session:
        other = h.users[1 if blocker == 0 else 0]
        session.add(creator.CreatorPreferences(owner_id=h.users[blocker], data={'blocked_user_ids': [other]})); session.commit()
    assert h.get(1).json() == []
    assert h.client.post(f"/api/notifications/activity/{row['id']}/opened", json={}, headers=h.headers(1)).status_code == 404


def test_feedback_targets_only_existing_authorized_staff_and_reply_notifies_submitter(h):
    request_id = str(uuid.uuid4())
    saved = h.feedback(request_id=request_id).json()
    assert h.feedback(request_id=request_id).status_code == 200
    for staff in (2, 3):
        assert [row['kind'] for row in h.get(staff).json()] == ['feedback']
    assert h.get(0).json() == [] and h.get(1).json() == [] and h.get(4).json() == []
    path = '/api/admin/inbox/feedback/' + saved['id']
    decision = {'status': 'resolved', 'expected_version': 0, 'reason': 'Reviewed synthetic test.', 'staff_reply': 'PRIVATE staff reply'}
    assert h.client.patch(path, json=decision, headers=h.headers(4)).status_code == 403
    assert h.client.patch(path, json=decision, headers=h.headers(3)).status_code == 200
    assert h.client.patch(path, json=decision, headers=h.headers(3)).status_code == 409
    reply = h.get(0).json()
    assert len(reply) == 1 and reply[0]['kind'] == 'feedback_reply' and 'peer_id' not in reply[0]
    assert 'PRIVATE' not in str(reply)
    unchanged = {**decision, 'expected_version': 1}
    assert h.client.patch(path, json=unchanged, headers=h.headers(3)).status_code == 200
    assert len(h.get(0).json()) == 1
    with h.factory() as session:
        session.get(admin.AdminUserState, h.users[3]).role = 'member'; session.commit()
    assert h.get(3).json() == []  # revoked staff cannot retain a feedback hint


def test_feedback_respects_blocks_self_and_suspension(h):
    with h.factory() as session:
        session.add(creator.CreatorPreferences(owner_id=h.users[3], data={'blocked_user_ids': [h.users[0]]})); session.commit()
    h.feedback()
    assert h.get(3).json() == [] and len(h.get(2).json()) == 1
    h.feedback(actor=2)
    assert len(h.get(2).json()) == 1  # no self notice
    with h.factory() as session:
        session.add(admin.AdminUserState(user_id=h.users[0], role='member', status='suspended')); session.commit()
    assert h.get(2).json() == []


def system_sources(h):
    from calendar_services import CalendarEvent, CalendarOccurrence
    from creation_campaigns import CreationCampaign
    from live_recordings import LiveRecording
    now = datetime.now(timezone.utc)
    with h.factory() as session:
        event = CalendarEvent(owner_id=h.users[1], request_id=str(uuid.uuid4()), request_hash='synthetic', data={}, status='active')
        session.add(event); session.flush()
        occurrence = CalendarOccurrence(owner_id=h.users[1], event_id=event.id, event_revision=event.revision,
            starts_at=now, ends_at=now + timedelta(hours=1), remind_at=now, status='reminder_ready')
        recording = LiveRecording(owner_id=h.users[1], stream_id=str(uuid.uuid4()), provider_asset_id=str(uuid.uuid4()),
            provider_session_id=str(uuid.uuid4()), provider_stream_id=str(uuid.uuid4()), policy={}, title='Private recording', status='ready')
        campaign = CreationCampaign(owner_id=h.users[1], request_id=str(uuid.uuid4()), request_hash='synthetic',
            item_id=str(uuid.uuid4()), name='Private campaign', title='Private title', status='completed')
        session.add_all([occurrence, recording, campaign]); session.flush()
        ids = {'calendar': occurrence.id, 'recordings': recording.id, 'campaigns': campaign.id}
        for kind, source_id in ids.items():
            for _ in range(2):
                notifications.enqueue_notification(session, h.users[1], kind, source_id)
        session.commit()
    return ids


def test_system_producer_hook_records_once_without_push_opt_in_and_rechecks_source(h):
    ids = system_sources(h)
    assert {row['kind'] for row in h.get(1).json()} == {'calendar', 'recordings', 'campaigns'}
    assert h.get(4).json() == []
    from live_recordings import LiveRecording
    with h.factory() as session:
        session.delete(session.get(LiveRecording, ids['recordings'])); session.commit()
    assert {row['kind'] for row in h.get(1).json()} == {'calendar', 'campaigns'}


def test_real_calendar_worker_commits_activity_once_and_rolls_it_back_with_source(h, monkeypatch):
    import calendar_services as calendar
    import calendar_worker
    import personal_media
    now = datetime.now(timezone.utc)
    monkeypatch.setattr(calendar.config, 'enabled', True)
    monkeypatch.setattr(calendar, 'now', lambda: now)
    with h.factory() as session:
        event = calendar.CalendarEvent(owner_id=h.users[1], request_id=str(uuid.uuid4()), request_hash='synthetic',
            data={'kind': 'reminder', 'title': 'Private system reminder'})
        session.add(event); session.flush()
        occurrence = calendar.CalendarOccurrence(owner_id=h.users[1], event_id=event.id, event_revision=event.revision,
            starts_at=now + timedelta(minutes=5), ends_at=now + timedelta(hours=1), remind_at=now - timedelta(seconds=1))
        session.add(occurrence); session.commit(); identifier = occurrence.id
    original = personal_media.record_activity
    def crash(*args, **kwargs):
        raise RuntimeError('Synthetic interruption before source transaction commit')
    monkeypatch.setattr(personal_media, 'record_activity', crash)
    with pytest.raises(RuntimeError):
        calendar_worker.tick(h.factory)
    with h.factory() as session:
        assert session.get(calendar.CalendarOccurrence, identifier).status == 'scheduled'
        assert session.scalar(select(func.count()).select_from(notifications.NotificationActivity)) == 0
    monkeypatch.setattr(personal_media, 'record_activity', original)
    assert calendar_worker.tick(h.factory) == 1
    assert calendar_worker.tick(h.factory) == 0
    assert [row['kind'] for row in h.get(1).json()] == ['calendar']
    assert h.get(4).json() == []


def test_message_push_is_generic_consented_and_revoked_after_read(h, monkeypatch):
    monkeypatch.setattr(notifications.config, 'enabled', True)
    monkeypatch.setattr(notifications, 'capabilities', lambda: {'encryption_ready': True, 'expo_ready': True, 'web_ready': False})
    monkeypatch.setattr(notifications, 'sender_capabilities', lambda: {'expo_ready': True})
    monkeypatch.setattr(notifications, 'cache', SimpleNamespace(get=lambda key: str(h.users[1])))
    with h.factory() as session:
        session.add(notifications.NotificationPreference(owner_id=h.users[1], enabled=True, categories=['messages']))
        session.add(notifications.PushDevice(owner_id=h.users[1], provider='expo', installation_id=str(uuid.uuid4()),
            label='Synthetic', fingerprint='synthetic-device', session_key='synthetic', endpoint_cipher='unused'))
        session.commit()
    h.message()
    with h.factory() as session:
        delivery = session.scalar(select(notifications.NotificationDelivery))
        assert delivery and notification_worker.current_permission(session, delivery)[1] is None
        payload = notifications.payload(delivery)
        assert payload['data']['category'] == 'messages' and payload['data']['route'] == 'Notifications'
        assert 'PRIVATE' not in str(payload) and 'sender' not in str(payload)
        row = session.scalar(select(notifications.NotificationActivity))
        row.opened_at = datetime.now(timezone.utc); session.commit()
        assert notification_worker.current_permission(session, delivery)[1] == 'revoked'


def test_activity_is_bounded_batched_and_account_cleanup_does_not_leave_peer_metadata(h):
    from sqlalchemy import event
    with h.factory() as session:
        for index in range(105):
            message = InboxMessage(sender_id=h.users[0], recipient_id=h.users[1], request_id=str(uuid.uuid4()),
                body=f'Private message {index}', created_at=datetime.now(timezone.utc))
            session.add(message); session.flush()
            activity.record_message(session, message)
        session.commit()
        engine = session.bind
    statements = []
    def sql(*args):
        statements.append(args[2])
    event.listen(engine, 'before_cursor_execute', sql)
    try:
        assert len(h.get(1).json()) == 100
    finally:
        event.remove(engine, 'before_cursor_execute', sql)
    assert len(statements) < 40  # reading a thread's notice history must be batched
    with h.factory() as session:
        notifications.delete_notification_data(session, h.users[0]); session.commit()
        assert session.scalar(select(func.count()).select_from(notifications.NotificationActivity)) == 0


def test_additive_activity_migration_is_idempotent(h):
    import importlib.util
    from pathlib import Path
    from alembic.migration import MigrationContext
    from alembic.operations import Operations
    path = Path(__file__).parent / 'migrations/versions/20261210_0024_notification_activity.py'
    spec = importlib.util.spec_from_file_location('activity_migration', path)
    migration = importlib.util.module_from_spec(spec); spec.loader.exec_module(migration)
    with h.factory() as session:
        migration.op = Operations(MigrationContext.configure(session.connection()))
        migration.upgrade(); migration.upgrade()
