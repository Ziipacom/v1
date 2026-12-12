"""Identify FrameWorks broadcasts without rebinding existing Livepeer receipts."""
from alembic import op
import sqlalchemy as sa


revision = '20261212_0027'
down_revision = '20261211_0026'
branch_labels = None
depends_on = None


def upgrade():
    # The first migration builds fresh databases from the current metadata.
    inspector = sa.inspect(op.get_bind())
    columns = {column['name'] for column in inspector.get_columns('live_streams')}
    if 'provider' not in columns:
        op.add_column('live_streams', sa.Column('provider', sa.String(16), nullable=False, server_default='livepeer'))
    if 'frameworks_relay_id' not in columns:
        op.add_column('live_streams', sa.Column('frameworks_relay_id', sa.String(256), nullable=True))
    indexes = {index['name'] for index in inspector.get_indexes('live_streams')}
    if 'ix_live_streams_frameworks_relay_id' not in indexes:
        op.create_index('ix_live_streams_frameworks_relay_id', 'live_streams', ['frameworks_relay_id'], unique=True)


def downgrade():
    raise RuntimeError('Reconcile active FrameWorks streams and preserve their bindings before downgrading.')
