"""Exercise private inbox routes against an isolated SQL database."""

from datetime import datetime, timedelta, timezone
from types import SimpleNamespace
from uuid import uuid4

from fastapi import Depends, FastAPI, HTTPException
from fastapi.testclient import TestClient
import pytest
from sqlalchemy import create_engine, select
from sqlalchemy.orm import sessionmaker
from sqlalchemy.pool import StaticPool

import app as core
import inbox_api as inbox
from account_services import AccountState
from admin_services import AdminUserState, enforce_account_active
from creator import CreatorPreferences
from inbox_feedback import InboxFeedback
from profile_follows import CreatorFollow


@pytest.fixture
def ctx():
    engine = create_engine('sqlite://', poolclass=StaticPool, connect_args={'check_same_thread': False})
    core.Base.metadata.create_all(engine)
    factory = sessionmaker(engine, expire_on_commit=False)
    state = {'actor_id': None}
    api = FastAPI()
    api.include_router(inbox.router)

    def connection():
        with factory() as session:
            yield session

    def actor(session=Depends(core.db)):
        person = session.get(core.User, state['actor_id']) if state['actor_id'] is not None else None
        if person is None:
            raise HTTPException(401, 'Sign in')
        enforce_account_active(session, person)
        return person

    api.dependency_overrides.update({core.db: connection, core.current_user: actor, core.guard: lambda: None})
    try:
        with factory() as session, TestClient(api) as client:
            alice = new_user(session, 'Studio Alice')
            bob = new_user(session, 'Studio Bob')
            carol = new_user(session, 'Creator Carol')
            state['actor_id'] = alice.id
            yield SimpleNamespace(
                client=client, session=session, state=state, alice=alice, bob=bob, carol=carol,
            )
    finally:
        engine.dispose()


def new_user(session, name, email=None):
    person = core.User(name=name, email=email or f'{uuid4()}@example.test', password_hash='unused')
    session.add(person)
    session.commit()
    return person


def conversation_url(peer):
    return f'/api/inbox/conversations/{peer.id}'


def as_actor(ctx, user):
    ctx.state['actor_id'] = user.id if user is not None else None


def send(ctx, peer, body, request_id=None):
    return ctx.client.post(conversation_url(peer), json={
        'body': body, 'request_id': request_id or str(uuid4()),
    })


def test_inbox_routes_require_sign_in(ctx):
    as_actor(ctx, None)
    assert ctx.client.get('/api/inbox/people', params={'q': 'studio'}).status_code == 401
    assert ctx.client.get('/api/inbox/conversations').status_code == 401
    assert ctx.client.get(conversation_url(ctx.bob)).status_code == 401
    assert send(ctx, ctx.bob, 'Hello').status_code == 401
    assert ctx.client.post('/api/inbox/messages/1/report', json={'body': 'Reason'}).status_code == 401


def test_people_search_filters_private_blocked_undiscoverable_and_suspended_people(ctx):
    names = ('Studio Private', 'Studio Hidden', 'Studio Suspended', 'Studio I blocked', 'Studio Blocked me')
    private, hidden, suspended, outgoing_block, incoming_block = [
        new_user(ctx.session, name) for name in names
    ]
    new_user(ctx.session, 'Unrelated name', email='studio-search@example.test')
    ctx.session.add_all([
        AccountState(owner_id=private.id, privacy={'profile_visibility': 'private'}),
        AccountState(owner_id=hidden.id, privacy={'discoverable': False}),
        AdminUserState(user_id=suspended.id, status='suspended'),
        CreatorPreferences(owner_id=ctx.alice.id, data={'blocked_user_ids': [outgoing_block.id]}),
        CreatorPreferences(owner_id=incoming_block.id, data={'blocked_creators': [ctx.alice.name]}),
    ])
    ctx.session.commit()

    result = ctx.client.get('/api/inbox/people', params={'q': 'sTuDiO'})
    assert result.status_code == 200
    assert 'no-store' in result.headers['cache-control']
    assert result.json() == [{'id': ctx.bob.id, 'name': ctx.bob.name}]
    assert ctx.client.get('/api/inbox/people', params={'q': 'studio-search'}).json() == []
    assert ctx.client.get('/api/inbox/people', params={'q': '%%'}).json() == []


def test_conversation_receipts_are_only_visible_to_participants(ctx):
    route = conversation_url(ctx.bob)
    empty = ctx.client.get(route)
    assert empty.status_code == 200 and 'no-store' in empty.headers['cache-control']
    assert empty.json() == {'person': {'id': ctx.bob.id, 'name': ctx.bob.name}, 'messages': [], 'next_before': None}
    send_result = send(ctx, ctx.bob, 'Hello, Bob.')
    assert send_result.status_code == 201
    first = send_result.json()
    assert set(first) == {'id', 'sender_id', 'body', 'created_at', 'reply_to_id', 'reply', 'read_at'}
    assert first['sender_id'] == ctx.alice.id
    assert first['body'] == 'Hello, Bob.'
    assert datetime.fromisoformat(first['created_at']).utcoffset() == timedelta(0)
    assert 'no-store' in send_result.headers['cache-control']
    assert ctx.client.get('/api/inbox/conversations').json() == [{
        'person': {'id': ctx.bob.id, 'name': ctx.bob.name}, 'last_message': first,
        'unread_count': 0,
    }]

    as_actor(ctx, ctx.bob)
    thread = ctx.client.get(conversation_url(ctx.alice)).json()
    assert thread['person'] == {'id': ctx.alice.id, 'name': ctx.alice.name}
    assert thread['messages'] == [first]
    reply = send(ctx, ctx.alice, 'Hi, Alice.')
    assert reply.status_code == 201
    as_actor(ctx, ctx.alice)
    assert ctx.client.get(route).json()['messages'] == [first, reply.json()]
    assert ctx.client.get('/api/inbox/conversations').json()[0]['last_message'] == reply.json()

    as_actor(ctx, ctx.carol)
    assert ctx.client.get('/api/inbox/conversations').json() == []
    for peer in (ctx.alice, ctx.bob):
        assert ctx.client.get(conversation_url(peer)).json()['messages'] == []


def test_message_request_id_retry_is_bound_to_sender_recipient_and_body(ctx):
    request_id = str(uuid4())
    first = send(ctx, ctx.bob, 'First message', request_id)
    retry = send(ctx, ctx.bob, 'First message', request_id)
    assert first.status_code == 201 and retry.status_code == 200
    assert retry.json() == first.json()
    assert send(ctx, ctx.bob, 'A changed body', request_id).status_code == 409
    assert send(ctx, ctx.carol, 'First message', request_id).status_code == 409
    assert ctx.client.get(conversation_url(ctx.carol)).json()['messages'] == []

    as_actor(ctx, ctx.bob)
    assert send(ctx, ctx.alice, 'Different sender', request_id).status_code == 201
    rows = list(ctx.session.scalars(select(inbox.InboxMessage).order_by(inbox.InboxMessage.id)))
    assert [(row.sender_id, row.recipient_id, row.body) for row in rows] == [
        (ctx.alice.id, ctx.bob.id, 'First message'), (ctx.bob.id, ctx.alice.id, 'Different sender'),
    ]


def test_quoted_reply_is_bound_to_thread_and_idempotent_payload(ctx):
    first = send(ctx, ctx.bob, 'Original ' + 'x' * 300).json()
    foreign = send(ctx, ctx.carol, 'Other conversation').json()
    as_actor(ctx, ctx.bob)
    payload = {'body': 'My reply 👍', 'request_id': str(uuid4()), 'reply_to_id': first['id']}
    route = conversation_url(ctx.alice)
    created = ctx.client.post(route, json=payload)
    assert created.status_code == 201
    receipt = created.json()
    assert receipt['reply'] == {'id': first['id'], 'sender_id': ctx.alice.id, 'body': first['body'][:240]}
    assert ctx.client.post(route, json=payload).json() == receipt
    assert ctx.client.post(route, json={**payload, 'reply_to_id': None}).status_code == 409
    assert ctx.client.post(route, json={**payload, 'request_id': str(uuid4()), 'reply_to_id': foreign['id']}).status_code == 404
    assert ctx.client.post(route, json={**payload, 'request_id': str(uuid4()), 'reply_to_id': 99999}).status_code == 404
    assert ctx.client.get(route).json()['messages'][-1]['reply'] == receipt['reply']
    assert inbox.export_inbox_data(ctx.session, ctx.bob.id)['messages'][-1]['reply'] == receipt['reply']


def test_only_recipient_can_mark_scoped_messages_read_and_retries_preserve_time(ctx):
    first = send(ctx, ctx.bob, 'First').json()
    second = send(ctx, ctx.bob, 'Second').json()
    unrelated = send(ctx, ctx.carol, 'Unrelated').json()
    route = conversation_url(ctx.bob)
    assert ctx.client.post(route + '/read', json={'through_id': second['id']}).json()['updated'] == 0
    assert ctx.client.get(route).json()['messages'][0]['read_at'] is None
    as_actor(ctx, ctx.bob)
    assert ctx.client.get('/api/inbox/conversations').json()[0]['unread_count'] == 2
    route = conversation_url(ctx.alice)
    assert ctx.client.post(route + '/read', json={'through_id': unrelated['id']}).status_code == 404
    assert ctx.client.post(route + '/read', json={'through_id': 999999}).status_code == 404
    assert ctx.client.post(route + '/read', json={'through_id': first['id']}).json()['updated'] == 1
    read = ctx.client.get(route).json()['messages'][0]['read_at']
    assert datetime.fromisoformat(read).utcoffset() == timedelta(0)
    assert ctx.client.get('/api/inbox/conversations').json()[0]['unread_count'] == 1
    assert ctx.client.post(route + '/read', json={'through_id': first['id']}).json()['updated'] == 0
    assert ctx.client.get(route).json()['messages'][0]['read_at'] == read
    as_actor(ctx, ctx.alice)
    assert ctx.client.get(conversation_url(ctx.bob)).json()['messages'][0]['read_at'] == read
    as_actor(ctx, ctx.carol)
    assert ctx.client.post(conversation_url(ctx.bob) + '/read', json={'through_id': first['id']}).status_code == 404


def test_block_prevents_read_receipts_and_reply_access(ctx):
    first = send(ctx, ctx.bob, 'Before blocking').json()
    ctx.session.add(CreatorPreferences(owner_id=ctx.alice.id, data={'blocked_user_ids': [ctx.bob.id]}))
    ctx.session.commit()
    as_actor(ctx, ctx.bob)
    route = conversation_url(ctx.alice)
    assert ctx.client.post(route + '/read', json={'through_id': first['id']}).status_code == 404
    assert ctx.client.post(route, json={'body': 'Reply', 'request_id': str(uuid4()), 'reply_to_id': first['id']}).status_code == 404
    assert ctx.session.get(inbox.InboxMessage, first['id']).read_at is None


@pytest.mark.parametrize('body', ['', '   ', 'x' * 2001, 'line\0with-nul', '\x1bcontrol', 42])
def test_invalid_message_body_is_rejected_without_saving(ctx, body):
    assert send(ctx, ctx.bob, body).status_code == 422
    assert ctx.session.scalar(select(inbox.InboxMessage.id)) is None


def test_malformed_request_id_and_extra_fields_are_rejected(ctx):
    assert send(ctx, ctx.bob, 'Hello', 'not-a-uuid').status_code == 422
    result = ctx.client.post(conversation_url(ctx.bob), json={
        'body': 'Hello', 'request_id': str(uuid4()), 'sender_id': ctx.carol.id,
    })
    assert result.status_code == 422
    assert ctx.session.scalar(select(inbox.InboxMessage.id)) is None


@pytest.mark.parametrize('blocker_name', ['alice', 'bob'])
@pytest.mark.parametrize('by_name', [False, True])
def test_block_hides_existing_conversation_in_both_directions(ctx, blocker_name, by_name):
    request_id = str(uuid4())
    sent = send(ctx, ctx.bob, 'Before the block', request_id)
    assert sent.status_code == 201
    blocker = getattr(ctx, blocker_name)
    blocked = ctx.bob if blocker.id == ctx.alice.id else ctx.alice
    data = {'blocked_creators': [blocked.name]} if by_name else {'blocked_user_ids': [blocked.id]}
    ctx.session.add(CreatorPreferences(owner_id=blocker.id, data=data))
    ctx.session.commit()

    for actor, peer in ((ctx.alice, ctx.bob), (ctx.bob, ctx.alice)):
        as_actor(ctx, actor)
        assert ctx.client.get('/api/inbox/conversations').json() == []
        assert ctx.client.get(conversation_url(peer)).status_code == 404
        assert send(ctx, peer, 'After the block').status_code == 404
    as_actor(ctx, ctx.alice)
    assert send(ctx, ctx.bob, 'Before the block', request_id).status_code == 404
    assert ctx.session.get(inbox.InboxMessage, sent.json()['id']) is not None


def test_private_recipient_allows_first_message_only_after_approved_follow(ctx):
    ctx.session.add(AccountState(owner_id=ctx.bob.id, privacy={'profile_visibility': 'private'}))
    follow = CreatorFollow(follower_id=ctx.alice.id, creator_id=ctx.bob.id, status='pending')
    ctx.session.add(follow)
    ctx.session.commit()
    route = conversation_url(ctx.bob)
    assert ctx.client.get(route).status_code == 404
    assert send(ctx, ctx.bob, 'Before approval').status_code == 404
    follow.status = 'accepted'
    ctx.session.commit()
    assert ctx.client.get(route).json()['messages'] == []
    sent = send(ctx, ctx.bob, 'After approval')
    assert sent.status_code == 201
    assert ctx.client.get('/api/inbox/people', params={'q': 'studio'}).json() == []
    follow.status = 'cancelled'
    ctx.session.commit()
    assert ctx.client.get(route).json()['messages'] == [sent.json()]


def test_suspension_hides_existing_threads_and_missing_people_do_not_resolve(ctx):
    assert send(ctx, ctx.bob, 'Before suspension').status_code == 201
    ctx.session.add(AdminUserState(user_id=ctx.bob.id, status='suspended'))
    ctx.session.commit()
    assert ctx.client.get('/api/inbox/conversations').json() == []
    for peer in (ctx.bob, ctx.alice, SimpleNamespace(id=999999)):
        assert ctx.client.get(conversation_url(peer)).status_code == 404
        assert send(ctx, peer, 'Unavailable recipient').status_code == 404
    as_actor(ctx, ctx.bob)
    assert ctx.client.get('/api/inbox/conversations').status_code == 403


def test_conversation_cursor_returns_older_messages_without_duplicates_or_cross_thread_leaks(ctx, monkeypatch):
    monkeypatch.setattr(inbox, 'PAGE_SIZE', 2)
    first = send(ctx, ctx.bob, 'First').json()
    unrelated = send(ctx, ctx.carol, 'Different recipient').json()
    as_actor(ctx, ctx.bob)
    second = send(ctx, ctx.alice, 'Second').json()
    as_actor(ctx, ctx.alice)
    third = send(ctx, ctx.bob, 'Third').json()
    fourth = send(ctx, ctx.bob, 'Fourth').json()
    route = conversation_url(ctx.bob)
    newest = ctx.client.get(route).json()
    assert newest['messages'] == [third, fourth]
    assert newest['next_before'] == third['id']
    older = ctx.client.get(route, params={'before': newest['next_before']}).json()
    assert older['messages'] == [first, second]
    assert older['next_before'] is None
    assert ctx.client.get(route, params={'before': unrelated['id']}).json()['messages'] == [first]
    assert ctx.client.get(route, params={'before': 0}).status_code == 422


def test_daily_limit_counts_only_new_recent_messages_from_sender(ctx, monkeypatch):
    monkeypatch.setattr(inbox, 'DAILY_SEND_LIMIT', 1)
    ctx.session.add(inbox.InboxMessage(
        sender_id=ctx.alice.id, recipient_id=ctx.carol.id, body='Yesterday',
        request_id=str(uuid4()), created_at=datetime.now(timezone.utc) - timedelta(days=2),
    ))
    ctx.session.commit()
    request_id = str(uuid4())
    assert send(ctx, ctx.bob, 'Today', request_id).status_code == 201
    assert send(ctx, ctx.bob, 'Today', request_id).status_code == 200
    assert send(ctx, ctx.carol, 'One too many').status_code == 429


def test_only_recipient_can_report_and_only_selected_message_is_snapshotted(ctx):
    target = send(ctx, ctx.bob, 'Message selected for review').json()
    send(ctx, ctx.bob, 'Private conversation context')
    path = f"/api/inbox/messages/{target['id']}/report"
    reason = {'body': 'Please review this message.'}
    assert ctx.client.post(path, json=reason).status_code == 404
    as_actor(ctx, ctx.carol)
    assert ctx.client.post(path, json=reason).status_code == 404

    as_actor(ctx, ctx.bob)
    receipt = ctx.client.post(path, json=reason)
    assert receipt.status_code == 200
    assert receipt.json()['kind'] == 'message_report'
    assert receipt.json()['body'] == reason['body']
    assert 'reported_message' not in receipt.json()
    assert ctx.client.post(path, json=reason).json()['id'] == receipt.json()['id']
    row = ctx.session.scalar(select(InboxFeedback))
    assert row.owner_id == ctx.bob.id and row.reported_sender_id == ctx.alice.id
    assert row.reported_message_id == target['id'] and row.reported_message_body == target['body']
    assert list(ctx.session.scalars(select(InboxFeedback.id))) == [row.id]


def test_account_export_and_deletion_are_scoped_to_participant(ctx):
    outgoing = send(ctx, ctx.bob, 'Message from Alice').json()
    as_actor(ctx, ctx.bob)
    incoming = send(ctx, ctx.alice, 'Message to Alice').json()
    unrelated = send(ctx, ctx.carol, 'Keep this other thread').json()
    report = ctx.client.post(f"/api/inbox/messages/{outgoing['id']}/report", json={'body': 'Review'})
    assert report.status_code == 200

    data = inbox.export_inbox_data(ctx.session, ctx.alice.id)
    assert data['messages'] == [
        {**outgoing, 'recipient_id': ctx.bob.id}, {**incoming, 'recipient_id': ctx.alice.id},
    ]
    assert data['feedback'] == []
    assert inbox.export_inbox_data(ctx.session, ctx.bob.id)['feedback'][0]['id'] == report.json()['id']

    inbox.delete_inbox_data(ctx.session, ctx.alice.id)
    ctx.session.commit()
    assert inbox.export_inbox_data(ctx.session, ctx.alice.id) == {'messages': [], 'feedback': []}
    assert inbox.export_inbox_data(ctx.session, ctx.bob.id) == {
        'messages': [{**unrelated, 'recipient_id': ctx.carol.id}], 'feedback': [],
    }


def test_additive_reply_migration_preserves_existing_messages_and_is_repeatable():
    import importlib.util
    from pathlib import Path
    from alembic.migration import MigrationContext
    from alembic.operations import Operations
    from sqlalchemy import inspect, text
    path = Path(__file__).parent / 'migrations/versions/20261210_0023_inbox_replies.py'
    spec = importlib.util.spec_from_file_location('inbox_reply_migration', path)
    migration = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(migration)
    assert migration.down_revision == '20261210_0022'
    engine = create_engine('sqlite://')
    try:
        with engine.begin() as connection:
            connection.execute(text('CREATE TABLE inbox_messages (id INTEGER PRIMARY KEY, sender_id INTEGER, recipient_id INTEGER, body TEXT)'))
            connection.execute(text("INSERT INTO inbox_messages VALUES (1, 1, 2, 'Existing private message')"))
            with Operations.context(MigrationContext.configure(connection)):
                migration.upgrade()
                migration.upgrade()
            assert connection.execute(text('SELECT body, reply_to_id, read_at FROM inbox_messages')).one() == ('Existing private message', None, None)
            columns = {column['name']: column for column in inspect(connection).get_columns('inbox_messages')}
            assert columns['reply_to_id']['nullable'] and columns['read_at']['nullable']
            assert any(index['name'] == 'ix_inbox_messages_recipient_read_sender' for index in inspect(connection).get_indexes('inbox_messages'))
    finally:
        engine.dispose()
