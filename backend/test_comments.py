"""Real comment/activity routes and dispatch authorization; no external sends."""
from datetime import datetime, timedelta, timezone
from types import SimpleNamespace
import importlib.util
import uuid

from fastapi import Depends, HTTPException, Request
from fastapi.testclient import TestClient
import pytest
from sqlalchemy import create_engine, func, select
from sqlalchemy.orm import sessionmaker
from sqlalchemy.pool import StaticPool

import app as main
import creator
import comment_services as comments
import notification_services as notifications
import notification_worker


@pytest.fixture
def h(monkeypatch):
    engine = create_engine('sqlite://', poolclass=StaticPool, connect_args={'check_same_thread': False})
    main.Base.metadata.create_all(engine)
    factory = sessionmaker(engine)
    with factory() as session:
        users = [main.User(name=f'Comment user {i}', email=f'comment-{i}@example.test', password_hash='synthetic') for i in range(4)]
        session.add_all(users); session.flush()
        item = creator.CreatorItem(owner_id=users[0].id, visibility='published', data={'category': 'video', 'title': 'Owned video'})
        other = creator.CreatorItem(owner_id=users[0].id, visibility='published', data={'category': 'music', 'title': 'Other'})
        session.add_all([item, other]); session.commit()
        ids, item_id, other_id = [u.id for u in users], item.id, other.id
    def database():
        with factory() as session:
            yield session
    def auth(request: Request, session=Depends(main.db)):
        try:
            user = session.get(main.User, int(request.headers.get('x-test-user', '0')))
        except ValueError:
            user = None
        if not user:
            raise HTTPException(401, 'Sign in')
        return user
    monkeypatch.setattr(main.app, 'dependency_overrides', {main.db: database, main.current_user: auth, main.guard: lambda: None})
    monkeypatch.setattr(comments, 'wake', lambda: None)
    monkeypatch.setattr(notifications.config, 'enabled', False)
    client = TestClient(main.app)
    result = SimpleNamespace(factory=factory, users=ids, item=item_id, other=other_id, client=client)
    result.headers = lambda index: {'x-test-user': str(ids[index])}
    result.post = lambda index, body, parent=None, item=None: client.post(f'/api/creator/items/{item or item_id}/comments',
        json={'body': body, **({'parent_id': parent} if parent else {})}, headers=result.headers(index))
    result.list = lambda index, item=None: client.get(f'/api/creator/items/{item or item_id}/comments', headers=result.headers(index))
    result.like = lambda index, cid, liked: client.put(f'/api/creator/items/{item_id}/comments/{cid}/like', json={'liked': liked}, headers=result.headers(index))
    result.activity = lambda index: client.get('/api/notifications/comment-activity', headers=result.headers(index))
    try:
        yield result
    finally:
        client.close(); engine.dispose()


def test_legacy_flat_shape_emoji_and_one_level_replies(h):
    root = h.post(1, 'Great video 🎬🔥').json()
    reply = h.post(2, 'Thanks 😊', root['id']).json()
    assert root['parent_id'] is None and reply['parent_id'] == root['id']
    assert root['creator'] == 'Comment user 1' and root['creator_id'] == h.users[1]
    assert root['likes_count'] == 0 and root['liked'] is False and root['created_at']
    assert root['creator_avatar_url'] is None
    assert h.post(3, 'No third level', reply['id']).status_code == 422
    assert h.post(3, 'Wrong item', root['id'], h.other).status_code == 404
    rows = h.list(3).json()
    assert isinstance(rows, list) and len(rows) == 2
    assert next(row for row in rows if row['id'] == root['id'])['replies_count'] == 1
    assert h.post(1, '   ').status_code == 422
    assert h.client.get(f'/api/creator/items/{h.item}/comments').status_code == 401


def test_likes_are_desired_state_viewer_scoped_and_do_not_duplicate_activity(h):
    root = h.post(1, 'Hello').json()
    for _ in range(2):
        receipt = h.like(2, root['id'], True).json()
        assert receipt['liked'] is True and receipt['likes_count'] == 1
    assert h.list(3).json()[0]['liked'] is False
    assert len(h.activity(1).json()) == 1
    for _ in range(2):
        assert h.like(2, root['id'], False).json()['likes_count'] == 0
    assert h.activity(1).json() == []
    assert h.like(2, root['id'], True).status_code == 200
    with h.factory() as session:
        assert session.scalar(select(func.count()).select_from(creator.CreatorCommentLike)) == 1
        assert session.scalar(select(func.count()).select_from(creator.CommentActivity).where(creator.CommentActivity.kind == 'like')) == 1


def test_recipient_locks_precede_rewards_and_visibility_is_checked_again(h, monkeypatch):
    import media_rewards
    parent = h.post(1, 'Original').json()
    calls = []
    real_participants = comments.lock_participants
    real_rewards = media_rewards.lock_user
    def participants(session, actor_id, item_id, comment_id=None):
        calls.append('participants')
        real_participants(session, actor_id, item_id, comment_id)
        # Simulate a privacy change becoming visible while waiting for a lock.
        session.get(creator.CreatorItem, item_id).visibility = 'draft'
        session.flush()
    def rewards(session, actor):
        calls.append('rewards')
        real_rewards(session, actor)
    monkeypatch.setattr(comments, 'lock_participants', participants)
    monkeypatch.setattr(media_rewards, 'lock_user', rewards)
    assert h.post(2, 'Must not be written', parent['id']).status_code == 404
    assert calls == ['participants', 'rewards']
    calls.clear()
    assert h.like(2, parent['id'], True).status_code == 404
    assert calls == ['participants', 'rewards']
    with h.factory() as session:
        assert session.scalar(select(func.count()).select_from(creator.CreatorComment)) == 1
        assert session.scalar(select(func.count()).select_from(creator.CreatorCommentLike)) == 0
        assert session.scalar(select(func.count()).select_from(creator.CommentActivity)) == 1


def test_suspended_actor_cannot_comment_after_initial_auth(h):
    from admin_services import AdminUserState
    with h.factory() as session:
        session.add(AdminUserState(user_id=h.users[1], status='suspended', role='member'))
        session.commit()
    # The fixture authenticates this account so this specifically exercises the
    # post-lock recheck, independently of the normal request auth guard.
    assert h.post(1, 'Must not be written').status_code == 403
    with h.factory() as session:
        assert session.scalar(select(func.count()).select_from(creator.CreatorComment)) == 0
        assert session.scalar(select(func.count()).select_from(creator.CommentActivity)) == 0


def test_reply_activity_recipient_dedup_no_self_and_opened_ownership(h):
    root = h.post(0, 'Creator comment').json()
    reply = h.post(1, 'Reply', root['id']).json()
    activity = h.activity(0).json()
    assert len(activity) == 1  # creator and parent author are the same recipient
    row = activity[0]
    assert row['kind'] == 'reply' and row['parent_id'] == root['id'] and row['comment_id'] == reply['id']
    assert row['category'] == 'video' and row['item_id'] == h.item and row['opened_at'] is None
    url = f"/api/notifications/comment-activity/{row['id']}/opened"
    assert h.client.post(url, json={}, headers=h.headers(2)).status_code == 404
    first = h.client.post(url, json={}, headers=h.headers(0)).json()
    assert first['opened_at']
    assert h.client.post(url, json={}, headers=h.headers(0)).json()['opened_at'] == first['opened_at']
    h.post(0, 'Own reply', root['id'])
    h.like(0, root['id'], True)
    assert len(h.activity(0).json()) == 1
    assert h.activity(1).json() == []


def test_reply_notifies_distinct_creator_and_parent_author(h):
    root = h.post(1, 'Original').json()
    h.post(2, 'Reply', root['id'])
    assert [row['kind'] for row in h.activity(0).json()] == ['comment', 'comment']
    assert [row['kind'] for row in h.activity(1).json()] == ['reply']


@pytest.mark.parametrize('blocked_by', [1, 2])
def test_bilateral_blocks_hide_parent_children_and_notifications(h, blocked_by):
    root = h.post(1, 'Original').json()
    child = h.post(2, 'Reply', root['id']).json()
    assert h.activity(1).json()
    other = 2 if blocked_by == 1 else 1
    with h.factory() as session:
        session.add(creator.CreatorPreferences(owner_id=h.users[blocked_by], data={'blocked_user_ids': [h.users[other]]}))
        session.commit()
    assert h.list(2).json() == []  # hidden root suppresses even my own child
    assert h.activity(1).json() == []
    assert h.like(2, root['id'], True).status_code == 404
    assert h.post(2, 'Blocked reply', root['id']).status_code == 404
    assert all(row['id'] != child['id'] for row in h.list(1).json())


def test_moderation_muting_and_private_post_rechecked_on_every_read(h):
    from admin_services import AdminCommentState, AdminContentState
    root = h.post(1, 'Original').json()
    h.post(2, 'Reply', root['id'])
    assert h.activity(0).json()
    with h.factory() as session:
        session.add(AdminCommentState(comment_id=root['id'], hidden=True))
        session.commit()
    assert h.list(3).json() == [] and h.activity(0).json() == []
    assert h.like(3, root['id'], True).status_code == 404
    with h.factory() as session:
        session.get(AdminCommentState, root['id']).hidden = False
        session.add(creator.CreatorPreferences(owner_id=h.users[3], data={'muted_words': ['original']}))
        session.commit()
    assert h.list(3).json() == []
    with h.factory() as session:
        session.add(AdminContentState(item_id=h.item, hidden=True)); session.commit()
    assert h.activity(0).json() == []
    assert h.list(1).status_code == 404
    with h.factory() as session:
        session.get(AdminContentState, h.item).hidden = False
        session.get(creator.CreatorItem, h.item).visibility = 'draft'; session.commit()
    assert h.activity(0).json() == [] and h.list(1).status_code == 404
    assert h.post(0, 'Private self-comment').status_code == 200
    assert h.activity(0).json() == []


def test_flat_list_includes_old_root_with_recent_replies_and_bounded_counts(h):
    old = datetime(2020, 1, 1, tzinfo=timezone.utc)
    with h.factory() as session:
        root = creator.CreatorComment(owner_id=h.users[1], item_id=h.item, body='Old root', created_at=old)
        session.add(root); session.flush(); root_id = root.id
        for index in range(500):
            session.add(creator.CreatorComment(owner_id=h.users[2], item_id=h.item, body=f'Reply {index}',
                parent_id=root_id, created_at=old + timedelta(days=1, seconds=index)))
        session.commit()
    from sqlalchemy import event
    statements = []
    def record_sql(connection, cursor, statement, parameters, context, executemany):
        statements.append(statement)
    with h.factory() as session:
        engine = session.bind
    event.listen(engine, 'before_cursor_execute', record_sql)
    try:
        rows = h.list(3).json()
    finally:
        event.remove(engine, 'before_cursor_execute', record_sql)
    assert len(statements) < 45  # 500-row candidate scan cannot cause per-row database work
    assert len(rows) == 101
    assert next(row for row in rows if row['id'] == root_id)['replies_count'] == 100
    assert all(row['parent_id'] in (None, root_id) for row in rows)


def test_generic_opt_in_push_rechecks_revocation_before_dispatch(h, monkeypatch):
    monkeypatch.setattr(notifications.config, 'enabled', True)
    monkeypatch.setattr(notifications, 'capabilities', lambda: {'encryption_ready': True, 'expo_ready': True, 'web_ready': False})
    monkeypatch.setattr(notifications, 'sender_capabilities', lambda: {'expo_ready': True})
    monkeypatch.setattr(notifications, 'cache', SimpleNamespace(get=lambda key: str(h.users[0])))
    with h.factory() as session:
        session.add(notifications.NotificationPreference(owner_id=h.users[0], enabled=True, categories=['comments']))
        session.add(notifications.PushDevice(id=str(uuid.uuid4()), owner_id=h.users[0], provider='expo',
            installation_id=str(uuid.uuid4()), status='active', revision=1, session_key='synthetic',
            endpoint_cipher='not-used-by-this-test', fingerprint='synthetic-fingerprint', label='Synthetic device'))
        session.commit()
    root = h.post(1, 'SECRET TEXT that must not enter push').json()
    with h.factory() as session:
        delivery = session.scalar(select(notifications.NotificationDelivery))
        assert delivery is not None
        assert notification_worker.current_permission(session, delivery)[1] is None
        payload = notifications.payload(delivery)
        assert payload['data']['category'] == 'comments'
        assert 'SECRET' not in str(payload) and root['id'] not in str(payload)
        session.get(creator.CreatorItem, h.item).visibility = 'draft'; session.commit()
        assert notification_worker.current_permission(session, delivery)[1] == 'revoked'


def test_account_and_item_cleanup_remove_threads_likes_and_activity(h):
    root = h.post(1, 'Original').json()
    h.post(2, 'Reply', root['id']); h.like(3, root['id'], True)
    with h.factory() as session:
        comments.delete_account_comments(session, h.users[1], [])
        session.commit()
        assert session.scalar(select(func.count()).select_from(creator.CreatorComment)) == 0
        assert session.scalar(select(func.count()).select_from(creator.CreatorCommentLike)) == 0
        assert session.scalar(select(func.count()).select_from(creator.CommentActivity)) == 0
    h.post(1, 'New')
    with h.factory() as session:
        comments.delete_item_comments(session, h.item); session.commit()
        assert session.scalar(select(func.count()).select_from(creator.CommentActivity)) == 0


def test_migration_upgrades_legacy_comment_table_preserving_rows(tmp_path):
    from alembic.migration import MigrationContext
    from alembic.operations import Operations
    from pathlib import Path
    from sqlalchemy import inspect, text
    path = Path(__file__).parent / 'migrations/versions/20261210_0022_threaded_comments.py'
    spec = importlib.util.spec_from_file_location('comment_migration', path)
    migration = importlib.util.module_from_spec(spec); spec.loader.exec_module(migration)
    engine = create_engine('sqlite:///' + str(tmp_path / 'legacy.sqlite'))
    with engine.begin() as connection:
        connection.execute(text('CREATE TABLE users (id INTEGER PRIMARY KEY)'))
        connection.execute(text('CREATE TABLE creator_items (id VARCHAR(36) PRIMARY KEY)'))
        connection.execute(text('CREATE TABLE creator_comments (id VARCHAR(36) PRIMARY KEY, owner_id INTEGER, item_id VARCHAR(64), body VARCHAR(1000), created_at DATETIME)'))
        connection.execute(text("INSERT INTO creator_comments (id,owner_id,item_id,body) VALUES ('legacy',1,'sample','Preserved')"))
        migration.op = Operations(MigrationContext.configure(connection))
        migration.upgrade(); migration.upgrade()
        assert 'parent_id' in {row['name'] for row in inspect(connection).get_columns('creator_comments')}
        assert {'creator_comment_likes', 'comment_activity'} <= set(inspect(connection).get_table_names())
        assert connection.execute(text('SELECT body,parent_id FROM creator_comments')).one() == ('Preserved', None)
    engine.dispose()
