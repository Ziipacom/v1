"""Private Remix projects and revisioned owner-controlled source permissions."""
from alembic import op
from sqlalchemy import inspect

revision = '20261125_0020'
down_revision = '20261125_0019'
branch_labels = None
depends_on = None


def upgrade():
    from remix_services import RemixPolicy, RemixProject
    for model in (RemixPolicy, RemixProject):
        model.__table__.create(op.get_bind(), checkfirst=True)
    from render_services import RenderJob
    bind = op.get_bind()
    schema = bind.schema_for_object(RenderJob.__table__)
    inspector = inspect(bind)
    tables = set(inspector.get_table_names(schema=schema))
    table = 'render_jobs' if 'render_jobs' in tables else 'render_jobs_v4'
    indexes = inspector.get_indexes(table, schema=schema)
    if not any(entry.get('column_names') == ['output_media_id'] for entry in indexes):
        op.create_index('ix_render_jobs_output_media_id', table, ['output_media_id'], unique=False, schema=schema)


def downgrade():
    raise RuntimeError('Preserve Remix attribution and rights receipts before a reviewed downgrade.')
