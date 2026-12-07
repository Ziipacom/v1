"""Inbox feedback receipts and private moderation boundaries."""
from types import SimpleNamespace
import uuid

from fastapi import FastAPI, HTTPException
from fastapi.testclient import TestClient
import pytest
from sqlalchemy import create_engine, select
from sqlalchemy.orm import sessionmaker
from sqlalchemy.pool import StaticPool

import app as main
import admin_services as admin
import inbox_feedback as feedback


INBOX = '/api/inbox/feedback'
QUEUE = '/api/admin/inbox/feedback'


@pytest.fixture
def workspace():
    engine = create_engine('sqlite://', poolclass=StaticPool, connect_args={'check_same_thread': False})
    main.Base.metadata.create_all(engine)
    factory = sessionmaker(engine, expire_on_commit=False)
    with factory() as session:
        users = [main.User(name=name, email=f'{name}@example.test', password_hash='fixture')
                 for name in ('sender', 'recipient', 'moderator')]
        session.add_all(users)
        session.flush()
        sender, recipient, moderator = users
        session.add(admin.AdminUserState(user_id=moderator.id, role='moderator', status='active'))
        session.commit()

    chosen = {'user': recipient}
    test_app = FastAPI()
    test_app.include_router(feedback.router)

    def current_user():
        if not chosen['user']:
            raise HTTPException(401, 'Please sign in.')
        return chosen['user']

    def db():
        with factory() as session:
            yield session

    test_app.dependency_overrides[main.current_user] = current_user
    test_app.dependency_overrides[main.db] = db
    test_app.dependency_overrides[main.guard] = lambda: None
    with TestClient(test_app) as client:
        yield SimpleNamespace(client=client, factory=factory, chosen=chosen, sender=sender,
                              recipient=recipient, moderator=moderator)
    engine.dispose()


def test_feedback_is_authenticated_bounded_idempotent_and_private(workspace):
    h = workspace
    submission = {'kind': 'suggestion', 'body': 'Keep a draft when leaving the editor.', 'request_id': str(uuid.uuid4())}
    h.chosen['user'] = None
    assert h.client.get(INBOX).status_code == 401
    assert h.client.post(INBOX, json=submission).status_code == 401
    h.chosen['user'] = h.recipient
    assert h.client.post(INBOX, json={**submission, 'body': '   '}).status_code == 422
    assert h.client.post(INBOX, json={**submission, 'body': 'x' * 2001}).status_code == 422
    assert h.client.post(INBOX, json={**submission, 'kind': 'message_report'}).status_code == 422
    first = h.client.post(INBOX, json=submission)
    assert first.status_code == 201
    assert first.headers['cache-control'] == 'private, no-store'
    repeat = h.client.post(INBOX, json=submission)
    assert repeat.status_code == 200 and repeat.json() == first.json()
    assert h.client.post(INBOX, json={**submission, 'body': 'Different content'}).status_code == 409
    assert h.client.get(INBOX + '?limit=101').status_code == 422
    assert h.client.get(INBOX).json() == {'items': [first.json()]}
    assert h.client.get(QUEUE).status_code == 403
    h.chosen['user'] = h.sender
    assert h.client.get(INBOX).json() == {'items': []}


def test_staff_reply_is_versioned_visible_to_submitter_and_excluded_from_audit(workspace):
    h = workspace
    receipt = h.client.post(INBOX, json={'kind': 'bug', 'body': 'The player closes before playback.',
                                        'request_id': str(uuid.uuid4())}).json()
    path = QUEUE + '/' + receipt['id']
    decision = {'status': 'resolved', 'expected_version': 0, 'reason': 'Validated the fix.',
                'staff_reply': 'Please try the updated player.'}
    assert h.client.patch(path, json=decision).status_code == 403
    h.chosen['user'] = h.moderator
    entry, = h.client.get(QUEUE).json()['items']
    assert entry['owner_id'] == h.recipient.id and entry['reported_message'] is None
    response = h.client.patch(path, json=decision)
    assert response.status_code == 200 and response.json()['version'] == 1
    assert h.client.patch(path, json=decision).status_code == 409
    assert h.client.get(QUEUE).json()['items'] == []
    assert h.client.get(QUEUE + '?status=resolved').json()['items'][0]['id'] == receipt['id']
    h.chosen['user'] = h.recipient
    rendered, = h.client.get(INBOX).json()['items']
    assert rendered['status'] == 'resolved' and rendered['staff_reply'] == decision['staff_reply']
    assert 'version' not in rendered and 'owner_id' not in rendered
    with h.factory() as session:
        audit, = session.scalars(select(admin.AdminAudit).where(admin.AdminAudit.target_id == receipt['id']))
        assert audit.after == {'status': 'resolved', 'version': 1, 'has_reply': True}
        assert decision['staff_reply'] not in str(audit.after)


def test_only_explicit_recipient_message_report_reaches_staff(workspace):
    h = workspace
    message = SimpleNamespace(id=24, sender_id=h.sender.id, recipient_id=h.recipient.id,
                              body='Selected private message.', created_at=admin.now())
    with h.factory() as session:
        with pytest.raises(HTTPException, match='Message not found'):
            feedback.record_message_report(session, h.sender, message, '')
        receipt = feedback.record_message_report(session, h.recipient, message, 'Please review.')
        message.body = 'Changed source text.'
        assert feedback.record_message_report(session, h.recipient, message, '') == receipt
        session.commit()
    assert h.client.get(INBOX).json()['items'] == [receipt]
    assert 'reported_message' not in receipt
    h.chosen['user'] = h.moderator
    report, = h.client.get(QUEUE).json()['items']
    assert report['reported_message'] == {'id': 24, 'sender_id': h.sender.id,
                                           'body': 'Selected private message.',
                                           'created_at': admin.stamp(message.created_at)}
