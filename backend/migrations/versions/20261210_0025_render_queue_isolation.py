"""Isolate the current render queue from binaries bound to its legacy name."""
from alembic import op
from sqlalchemy import inspect, text

revision = '20261210_0025'
down_revision = '20261210_0024'
branch_labels = None
depends_on = None

OLD = 'render_jobs'
CURRENT = 'render_jobs_v4'


def upgrade():
    from render_services import RenderJob
    bind = op.get_bind()
    schema = bind.schema_for_object(RenderJob.__table__)
    inspector = inspect(bind)
    tables = set(inspector.get_table_names(schema=schema))
    views = set(inspector.get_view_names(schema=schema))
    if {OLD, CURRENT} & views:
        raise RuntimeError('Render queue isolation requires physical tables, not views.')
    if OLD in tables and CURRENT in tables:
        raise RuntimeError('Both render queue names exist; resolve their provenance before isolation.')
    if OLD not in tables:
        if CURRENT not in tables:
            raise RuntimeError('No render queue exists to isolate.')
        required = {'id', 'owner_id', 'item_id', 'status', 'lease_until', 'claim_token', 'input_fingerprint', 'output_media_id'}
        if not required.issubset({column['name'] for column in inspector.get_columns(CURRENT, schema=schema)}):
            raise RuntimeError('The isolated render queue is incomplete.')
        return  # Fresh current metadata or an already completed direct upgrade.

    preparer = bind.dialect.identifier_preparer
    qualified = ((preparer.quote_schema(schema) + '.') if schema else '') + preparer.quote(OLD)
    if bind.dialect.name == 'postgresql':
        # Stop rather than wait behind an active renderer or an unknown writer.
        # The lock is held through lease inspection, rename and migration commit.
        bind.execute(text("SET LOCAL lock_timeout = '5s'"))
        bind.execute(text("SET LOCAL statement_timeout = '30s'"))
        bind.execute(text(f'LOCK TABLE {qualified} IN ACCESS EXCLUSIVE MODE'))
    elif bind.dialect.name == 'sqlite':
        # Serialize writers before the lease read without changing any row.
        bind.execute(text('PRAGMA busy_timeout = 5000'))
        bind.execute(text(f'UPDATE {qualified} SET id = id WHERE 0'))
    else:
        raise RuntimeError('Render queue isolation requires PostgreSQL or SQLite.')
    active = bind.scalar(text(f"SELECT count(*) FROM {qualified} WHERE status = 'processing' AND lease_until > CURRENT_TIMESTAMP"))
    if active:
        raise RuntimeError('Active render leases must finish before isolating the queue.')
    # Preserve every row/token/receipt/index/FK. Expired processing leases retain
    # normal bounded recovery. The old SQL name disappears atomically; no view
    # or alias is created for a legacy binary to follow into the current queue.
    op.rename_table(OLD, CURRENT, schema=schema)


def downgrade():
    raise RuntimeError('Render queue isolation cannot be downgraded automatically.')
