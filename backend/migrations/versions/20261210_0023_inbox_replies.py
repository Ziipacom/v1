"""Quoted replies and recipient read receipts for private conversations."""
from alembic import op
import sqlalchemy as sa

revision = '20261210_0023'
down_revision = '20261210_0022'
branch_labels = None
depends_on = None


def upgrade():
    columns = {column['name'] for column in sa.inspect(op.get_bind()).get_columns('inbox_messages')}
    if 'reply_to_id' not in columns:
        op.add_column('inbox_messages', sa.Column('reply_to_id', sa.Integer(), nullable=True))
    if 'read_at' not in columns:
        op.add_column('inbox_messages', sa.Column('read_at', sa.DateTime(timezone=True), nullable=True))
    indexes = {index['name'] for index in sa.inspect(op.get_bind()).get_indexes('inbox_messages')}
    if 'ix_inbox_messages_recipient_read_sender' not in indexes:
        op.create_index('ix_inbox_messages_recipient_read_sender', 'inbox_messages', ['recipient_id', 'read_at', 'sender_id'])


def downgrade():
    op.drop_index('ix_inbox_messages_recipient_read_sender', table_name='inbox_messages')
    with op.batch_alter_table('inbox_messages') as table:
        table.drop_column('read_at')
        table.drop_column('reply_to_id')
