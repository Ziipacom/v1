"""Add persistent, owner-scoped media render jobs."""
from alembic import op
from sqlalchemy import inspect

revision = '20260909_0003'
down_revision = '20260909_0002'
branch_labels = None
depends_on = None


def upgrade():
    from render_services import RenderJob
    bind = op.get_bind()
    schema = bind.schema_for_object(RenderJob.__table__)
    tables = set(inspect(bind).get_table_names(schema=schema))
    # Current metadata can precreate the isolated table in revision 0001. Preserve a real
    # historical queue if present; never create a second queue alongside it.
    if 'render_jobs' not in tables:
        RenderJob.__table__.create(bind=bind, checkfirst=True)
    from live_api import TwitchDestination
    TwitchDestination.__table__.create(bind=op.get_bind(), checkfirst=True)


def downgrade():
    # Preserve saved render receipts and media on an application rollback.
    pass
