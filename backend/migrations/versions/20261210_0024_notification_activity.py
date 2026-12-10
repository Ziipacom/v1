"""Recipient-owned in-app notifications independent of push enrollment."""
from alembic import op

revision = '20261210_0024'
down_revision = '20261210_0023'
branch_labels = None
depends_on = None


def upgrade():
    from notification_services import NotificationActivity
    NotificationActivity.__table__.create(op.get_bind(), checkfirst=True)


def downgrade():
    raise RuntimeError('Preserve notification activity before a reviewed downgrade.')
