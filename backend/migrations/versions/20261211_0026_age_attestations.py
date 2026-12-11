"""Add private, versioned age-band receipts without backfilling legacy accounts."""
from alembic import op
import sqlalchemy as sa


revision = '20261211_0026'
down_revision = '20261210_0025'
branch_labels = None
depends_on = None


def upgrade():
    # The initial migration uses Base.metadata.create_all on a fresh database.
    if sa.inspect(op.get_bind()).has_table('account_age_attestations'):
        return
    op.create_table(
        'account_age_attestations',
        sa.Column('owner_id', sa.Integer(), sa.ForeignKey('users.id', ondelete='CASCADE'), primary_key=True),
        sa.Column('age_band', sa.String(5), nullable=False),
        sa.Column('eligibility_contract', sa.String(30), nullable=False),
        sa.Column('policy_version', sa.String(30), nullable=False),
        sa.Column('attested_at', sa.DateTime(timezone=True), nullable=False),
        sa.CheckConstraint("age_band IN ('13-15', '16-17', '18+')", name='ck_account_age_band'),
    )


def downgrade():
    raise RuntimeError('Preserve private age attestations before a reviewed downgrade.')
