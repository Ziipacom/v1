"""One-level comment threads, desired-state likes and private activity."""
from alembic import op
from sqlalchemy import Column, ForeignKey, String, inspect

revision = '20261210_0022'
down_revision = '20261207_0021'
branch_labels = None
depends_on = None


def upgrade():
    connection = op.get_bind()
    columns = {column['name'] for column in inspect(connection).get_columns('creator_comments')}
    if 'parent_id' not in columns:
        with op.batch_alter_table('creator_comments') as batch:
            batch.add_column(Column('parent_id', String(36), nullable=True))
            batch.create_foreign_key('fk_creator_comments_parent_id', 'creator_comments', ['parent_id'], ['id'], ondelete='CASCADE')
            batch.create_index('ix_creator_comments_parent_id', ['parent_id'])
    from creator import CreatorCommentLike, CommentActivity
    for model in (CreatorCommentLike, CommentActivity):
        model.__table__.create(connection, checkfirst=True)


def downgrade():
    raise RuntimeError('Preserve comment threads, likes and private activity before a reviewed downgrade.')
