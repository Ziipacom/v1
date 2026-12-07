"""Private conversations and a restricted queue for user feedback."""
from alembic import op

revision = '20261207_0021'
down_revision = '20261125_0020'
branch_labels = None
depends_on = None


def upgrade():
    from inbox_api import InboxMessage
    from inbox_feedback import InboxFeedback
    for model in (InboxMessage, InboxFeedback):
        model.__table__.create(op.get_bind(), checkfirst=True)


def downgrade():
    raise RuntimeError('Preserve inbox messages and feedback before a reviewed downgrade.')
