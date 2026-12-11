"""Exercise the render queue cutover against real SQLite and local PostgreSQL."""
from datetime import datetime, timedelta, timezone
import uuid

import pytest
from alembic import command
from sqlalchemy import MetaData, Table, create_engine, inspect, select, text
from sqlalchemy.exc import ProgrammingError
from sqlalchemy.orm import Session

import app
import render_migrate


OLD_QUEUE = 'render_jobs'
NEW_QUEUE = 'render_jobs_v4'
BEFORE_CUTOVER = '20261210_0024'
AFTER_CUTOVER = '20261210_0025'


def upgrade(connection, revision):
    config = render_migrate.migration_config()
    config.attributes['connection'] = connection
    command.upgrade(config, revision)


@pytest.fixture(params=['sqlite', 'postgresql'])
def legacy_database(request):
    if request.param == 'sqlite':
        engine = create_engine('sqlite://')
    else:
        if app.engine.dialect.name != 'postgresql' or app.engine.url.host not in {'localhost', '127.0.0.1', '::1'}:
            pytest.skip('Render queue cutover acceptance requires local PostgreSQL')
        engine = create_engine(app.engine.url)

    try:
        with engine.connect() as connection, connection.begin() as transaction:
            if request.param == 'postgresql':
                schema = 'ziipa_render_cutover_' + uuid.uuid4().hex
                connection.execute(text(f'CREATE SCHEMA "{schema}"'))
                connection.execute(text(f'SET LOCAL search_path TO "{schema}"'))
            try:
                upgrade(connection, BEFORE_CUTOVER)
                # The initial migration imports current metadata. Restore the table
                # name used by an already-deployed 0024 database before seeding it.
                connection.execute(text('ALTER TABLE render_jobs_v4 RENAME TO render_jobs'))
                yield connection
            finally:
                transaction.rollback()
    finally:
        engine.dispose()


def seed_legacy_job(connection, status, *, lease_until=None):
    now = datetime.now(timezone.utc)
    with Session(connection, join_transaction_mode='rollback_only') as session:
        owner = app.User(name='Render fixture', email=f'{uuid.uuid4().hex}@example.test',
                         password_hash='unused')
        session.add(owner)
        session.flush()
        owner_id = owner.id
        session.commit()
    queue = Table(OLD_QUEUE, MetaData(), autoload_with=connection)
    job_id = str(uuid.uuid4())
    connection.execute(queue.insert().values(
        id=job_id, owner_id=owner_id, item_id=str(uuid.uuid4()), input_fingerprint='a' * 64,
        snapshot={'schema': 3, 'fixture': job_id}, status=status, detail=f'Synthetic {status} receipt',
        output_media_id=str(uuid.uuid4()), output_sha256='b' * 64 if status == 'ready' else '',
        source_sha256='c' * 64 if status == 'ready' else '',
        output_width=1280 if status == 'ready' else None, output_height=720 if status == 'ready' else None,
        duration=6 if status == 'ready' else None, attempts=0 if status == 'queued' else 1,
        claim_token='synthetic-lease' if status == 'processing' else '',
        lease_until=lease_until, created_at=now, updated_at=now,
    ))
    return job_id


def queue_contents(connection, name):
    queue = Table(name, MetaData(), autoload_with=connection)
    return {row.id: dict(row._mapping) for row in connection.execute(select(queue))}


def test_cutover_preserves_jobs_and_blocks_an_old_prepared_worker(legacy_database):
    connection = legacy_database
    queued = seed_legacy_job(connection, 'queued')
    seed_legacy_job(connection, 'ready')
    seed_legacy_job(connection, 'processing', lease_until=datetime.now(timezone.utc) - timedelta(minutes=5))
    jobs = queue_contents(connection, OLD_QUEUE)
    previous = inspect(connection)
    old_indexes = {tuple(entry['column_names']) for entry in previous.get_indexes(OLD_QUEUE)}
    old_uniques = {tuple(entry['column_names']) for entry in previous.get_unique_constraints(OLD_QUEUE)}
    old_foreign_keys = {tuple(entry['constrained_columns']) for entry in previous.get_foreign_keys(OLD_QUEUE)}
    postgres = connection.dialect.name == 'postgresql'
    if postgres:
        connection.execute(text(
            'PREPARE old_render_queue_claim AS SELECT id FROM render_jobs '
            "WHERE status = 'queued' ORDER BY created_at LIMIT 1 FOR UPDATE SKIP LOCKED"
        ))
        assert connection.scalar(text('EXECUTE old_render_queue_claim')) == queued

    upgrade(connection, AFTER_CUTOVER)
    assert connection.scalar(text('SELECT version_num FROM alembic_version')) == AFTER_CUTOVER
    restored = inspect(connection)
    assert OLD_QUEUE not in restored.get_table_names()
    assert OLD_QUEUE not in restored.get_view_names()
    assert queue_contents(connection, NEW_QUEUE) == jobs
    assert {tuple(entry['column_names']) for entry in restored.get_indexes(NEW_QUEUE)} == old_indexes
    assert {tuple(entry['column_names']) for entry in restored.get_unique_constraints(NEW_QUEUE)} == old_uniques
    assert {tuple(entry['constrained_columns']) for entry in restored.get_foreign_keys(NEW_QUEUE)} == old_foreign_keys

    if postgres:
        with pytest.raises(ProgrammingError) as failed_claim, connection.begin_nested():
            connection.execute(text('EXECUTE old_render_queue_claim'))
        assert failed_claim.value.orig.sqlstate == '42P01'  # undefined_table
        assert connection.scalar(text(
            "SELECT id FROM render_jobs_v4 WHERE status='queued' LIMIT 1 FOR UPDATE SKIP LOCKED"
        )) == queued


def test_cutover_keeps_the_legacy_queue_if_any_render_lease_is_active(legacy_database):
    connection = legacy_database
    seed_legacy_job(connection, 'processing', lease_until=datetime.now(timezone.utc) + timedelta(minutes=10))
    jobs = queue_contents(connection, OLD_QUEUE)
    with pytest.raises(RuntimeError, match='Active render leases must finish'), connection.begin_nested():
        upgrade(connection, AFTER_CUTOVER)

    assert connection.scalar(text('SELECT version_num FROM alembic_version')) == BEFORE_CUTOVER
    assert NEW_QUEUE not in inspect(connection).get_table_names()
    assert queue_contents(connection, OLD_QUEUE) == jobs
