"""Private Inbox feedback and explicit message reports for staff review."""
from datetime import datetime, timedelta, timezone
from typing import Literal
import uuid

from fastapi import APIRouter, Depends, HTTPException, Query, Response
from pydantic import BaseModel, ConfigDict, Field, field_validator
from sqlalchemy import DateTime, ForeignKey, Index, String, UniqueConstraint, func, select
from sqlalchemy.orm import Mapped, Session, mapped_column

from admin_api import page_result, private_response
import admin_services as admin
from app import Base, User, current_user, db, guard
from creator import _locked_preferences


router = APIRouter(dependencies=[Depends(current_user), Depends(private_response)])
FeedbackKind = Literal['comment', 'bug', 'suggestion']
FeedbackStatus = Literal['open', 'reviewing', 'resolved', 'dismissed']
MAX_BODY = 2000
DAILY_SUBMISSIONS = 20


class InboxFeedback(Base):
    __tablename__ = 'inbox_feedback'
    __table_args__ = (
        UniqueConstraint('owner_id', 'request_id', name='uq_inbox_feedback_owner_request'),
        UniqueConstraint('owner_id', 'reported_message_id', name='uq_inbox_feedback_owner_message'),
        Index('ix_inbox_feedback_owner_created', 'owner_id', 'created_at', 'id'),
        Index('ix_inbox_feedback_status_created', 'status', 'created_at', 'id'),
    )

    id: Mapped[str] = mapped_column(String(36), primary_key=True, default=lambda: str(uuid.uuid4()))
    owner_id: Mapped[int] = mapped_column(ForeignKey('users.id', ondelete='CASCADE'))
    kind: Mapped[str] = mapped_column(String(20))
    body: Mapped[str] = mapped_column(String(MAX_BODY))
    request_id: Mapped[str | None] = mapped_column(String(36), nullable=True)
    status: Mapped[str] = mapped_column(String(15), default='open')
    staff_reply: Mapped[str | None] = mapped_column(String(MAX_BODY), nullable=True)
    version: Mapped[int] = mapped_column(default=0)
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=admin.now)
    updated_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=admin.now)
    # Capture only the message the recipient explicitly reports. A separate
    # snapshot keeps review evidence independent of private conversation access.
    reported_message_id: Mapped[int | None] = mapped_column(nullable=True)
    reported_sender_id: Mapped[int | None] = mapped_column(ForeignKey('users.id', ondelete='CASCADE'), nullable=True)
    reported_message_body: Mapped[str | None] = mapped_column(String(MAX_BODY), nullable=True)
    reported_message_created_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), nullable=True)


def plain_text(value: str, *, allow_empty: bool = False) -> str:
    value = value.replace('\r\n', '\n').strip()
    if len(value) > MAX_BODY or (not value and not allow_empty) or any(
        (ord(character) < 32 and character not in '\n\t') or ord(character) == 127
        for character in value
    ):
        raise ValueError('Enter plain text of up to 2,000 characters.')
    return value


class FeedbackInput(BaseModel):
    model_config = ConfigDict(extra='forbid')
    kind: FeedbackKind
    body: str = Field(min_length=1, max_length=MAX_BODY)
    request_id: uuid.UUID

    @field_validator('body')
    @classmethod
    def validate_body(cls, value):
        return plain_text(value)


class FeedbackDecision(admin.Decision):
    status: FeedbackStatus
    staff_reply: str | None = Field(default=None, max_length=MAX_BODY)

    @field_validator('staff_reply')
    @classmethod
    def validate_reply(cls, value):
        return plain_text(value) if value is not None else value


def receipt(row):
    return {'id': row.id, 'kind': row.kind, 'body': row.body, 'status': row.status,
            'staff_reply': row.staff_reply, 'created_at': admin.stamp(row.created_at),
            'updated_at': admin.stamp(row.updated_at)}


def staff_receipt(row):
    message = None if row.reported_message_id is None else {
        'id': row.reported_message_id, 'sender_id': row.reported_sender_id,
        'body': row.reported_message_body,
        'created_at': admin.stamp(row.reported_message_created_at),
    }
    return {**receipt(row), 'owner_id': row.owner_id, 'version': row.version,
            'reported_message': message}


def feedback_for(owner_id):
    return select(InboxFeedback).where(InboxFeedback.owner_id == owner_id).order_by(
        InboxFeedback.created_at.desc(), InboxFeedback.id.desc(),
    )


def enforce_submission_limit(session, owner_id, *, reporting=False):
    since = admin.now() - timedelta(days=1)
    recent = session.scalar(select(func.count()).select_from(InboxFeedback).where(
        InboxFeedback.owner_id == owner_id, InboxFeedback.created_at >= since,
        (InboxFeedback.kind == 'message_report') if reporting else (InboxFeedback.kind != 'message_report'),
    ))
    if recent >= DAILY_SUBMISSIONS:
        raise HTTPException(429, 'You reached the daily feedback limit. Try again tomorrow.')


def export_feedback(session, owner_id):
    return [receipt(row) for row in session.scalars(feedback_for(owner_id))]


@router.get('/api/inbox/feedback')
def list_feedback(limit: int = Query(default=50, ge=1, le=100),
                  user: User = Depends(current_user), session: Session = Depends(db)):
    return {'items': [receipt(row) for row in session.scalars(feedback_for(user.id).limit(limit))]}


@router.post('/api/inbox/feedback', status_code=201, dependencies=[Depends(guard)])
def post_feedback(data: FeedbackInput, response: Response,
                  user: User = Depends(current_user), session: Session = Depends(db)):
    _locked_preferences(session, user)
    admin.enforce_account_active(session, user)
    request_id = str(data.request_id)
    row = session.scalar(select(InboxFeedback).where(
        InboxFeedback.owner_id == user.id, InboxFeedback.request_id == request_id,
    ))
    if row:
        if row.kind != data.kind or row.body != data.body:
            raise HTTPException(409, 'This feedback request was already used. Start a new submission.')
        response.status_code = 200
        return receipt(row)
    enforce_submission_limit(session, user.id)
    row = InboxFeedback(owner_id=user.id, kind=data.kind, body=data.body, request_id=request_id)
    session.add(row)
    session.flush()
    result = receipt(row)
    from activity_services import record_feedback
    record_feedback(session, row)
    session.commit()
    return result


def record_message_report(session, user, message, body):
    """Store the chosen message in the caller's locked, authenticated transaction."""
    if message.recipient_id != user.id or message.sender_id == user.id:
        raise HTTPException(404, 'Message not found.')
    try:
        body = plain_text(body, allow_empty=True)
    except ValueError as error:
        raise HTTPException(422, str(error)) from error
    row = session.scalar(select(InboxFeedback).where(
        InboxFeedback.owner_id == user.id, InboxFeedback.reported_message_id == message.id,
    ))
    if row:
        return receipt(row)
    enforce_submission_limit(session, user.id, reporting=True)
    row = InboxFeedback(owner_id=user.id, kind='message_report', body=body,
                        reported_message_id=message.id, reported_sender_id=message.sender_id,
                        reported_message_body=message.body,
                        reported_message_created_at=message.created_at)
    session.add(row)
    session.flush()
    from activity_services import record_feedback
    record_feedback(session, row)
    return receipt(row)


@router.get('/api/admin/inbox/feedback')
def review_queue(status: Literal['open', 'reviewing', 'resolved', 'dismissed', 'all'] = 'open',
                 page: int = Query(default=1, ge=1, le=100000),
                 page_size: int = Query(default=25, ge=1, le=100),
                 user: User = Depends(current_user), session: Session = Depends(db)):
    admin.require_permission(session, user, 'reports.read')
    query = select(InboxFeedback).order_by(InboxFeedback.created_at.desc(), InboxFeedback.id.desc())
    if status != 'all':
        query = query.where(InboxFeedback.status == status)
    return page_result(session, query, staff_receipt, page, page_size)


@router.patch('/api/admin/inbox/feedback/{feedback_id}', dependencies=[Depends(guard)])
def review_feedback(feedback_id: uuid.UUID, data: FeedbackDecision,
                    user: User = Depends(current_user), session: Session = Depends(db)):
    role = admin.decision_start(session, user, 'reports.triage')
    row = session.scalar(select(InboxFeedback).where(InboxFeedback.id == str(feedback_id)).with_for_update())
    if not row:
        raise HTTPException(404, 'Feedback not found.')
    admin._can_moderate_target(session, role, row.reported_sender_id)
    admin.check_version(row, data.expected_version)
    before = {'status': row.status, 'version': row.version, 'has_reply': row.staff_reply is not None}
    row.status = data.status
    row.version += 1
    row.updated_at = admin.now()
    if data.staff_reply is not None and data.staff_reply != row.staff_reply:
        row.staff_reply = data.staff_reply
        from activity_services import record_feedback_reply
        record_feedback_reply(session, row, user.id)
    admin.audit(session, user, 'inbox.feedback.reviewed', 'inbox_feedback', row.id, data.reason, before,
                {'status': row.status, 'version': row.version, 'has_reply': row.staff_reply is not None})
    result = staff_receipt(row)
    session.commit()
    return result
