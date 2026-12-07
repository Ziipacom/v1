"""Private, account-scoped Ziipa conversations."""
from datetime import datetime, timedelta, timezone
from typing import Annotated
import uuid

from fastapi import APIRouter, Depends, HTTPException, Path, Query, Response
from pydantic import BaseModel, ConfigDict, Field, field_validator
from sqlalchemy import (CheckConstraint, DateTime, ForeignKey, Index, String,
                        UniqueConstraint, and_, case, delete, func, or_, select, update)
from sqlalchemy.orm import Mapped, Session, mapped_column

from app import Base, User, current_user, db, guard
from admin_services import AdminUserState, enforce_account_active
import creator
from inbox_feedback import MAX_BODY, plain_text
from profile_follows import follow_target

router = APIRouter(prefix='/api/inbox', dependencies=[Depends(current_user)])
NO_STORE = {'Cache-Control': 'private, no-store'}
PAGE_SIZE = 50
DAILY_SEND_LIMIT = 200


class InboxMessage(Base):
    __tablename__ = 'inbox_messages'
    __table_args__ = (
        UniqueConstraint('sender_id', 'request_id', name='uq_inbox_message_request'),
        CheckConstraint('sender_id <> recipient_id', name='ck_inbox_message_distinct_people'),
        Index('ix_inbox_messages_sender_recipient_id', 'sender_id', 'recipient_id', 'id'),
        Index('ix_inbox_messages_recipient_sender_id', 'recipient_id', 'sender_id', 'id'),
        Index('ix_inbox_messages_sender_created', 'sender_id', 'created_at'),
        {'sqlite_autoincrement': True},
    )
    id: Mapped[int] = mapped_column(primary_key=True)
    sender_id: Mapped[int] = mapped_column(ForeignKey('users.id', ondelete='CASCADE'))
    recipient_id: Mapped[int] = mapped_column(ForeignKey('users.id', ondelete='CASCADE'))
    request_id: Mapped[str] = mapped_column(String(36))
    body: Mapped[str] = mapped_column(String(2000))
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True))


PositiveId = Annotated[int, Path(ge=1, le=2147483647)]


class MessageText(BaseModel):
    model_config = ConfigDict(extra='forbid')
    body: str = Field(strict=True, min_length=1, max_length=MAX_BODY)

    @field_validator('body')
    @classmethod
    def validate_body(cls, value):
        return plain_text(value)


class MessageInput(MessageText):
    request_id: uuid.UUID


def person_receipt(person):
    return {'id': person.id, 'name': person.name}


def message_receipt(message):
    created = message.created_at
    return {'id': message.id, 'sender_id': message.sender_id, 'body': message.body,
            'created_at': (created if created.tzinfo else created.replace(tzinfo=timezone.utc)).isoformat()}


def involving(user_id):
    return or_(InboxMessage.sender_id == user_id, InboxMessage.recipient_id == user_id)


def between(user_id, peer_id):
    return or_(and_(InboxMessage.sender_id == user_id, InboxMessage.recipient_id == peer_id),
               and_(InboxMessage.sender_id == peer_id, InboxMessage.recipient_id == user_id))


def available_peer(session, user, peer_id):
    if user.id != peer_id:
        try:
            return follow_target(session, user, peer_id)
        except HTTPException as error:
            if error.status_code != 404:
                raise
    raise HTTPException(404, 'This person is unavailable.')


def conversation_peer(session, user, peer_id):
    peer = available_peer(session, user, peer_id)
    if (creator.account_allows_view(session, peer_id, user.id)
            or session.scalar(select(InboxMessage.id).where(between(user.id, peer_id)).limit(1))):
        return peer
    raise HTTPException(404, 'This person is unavailable.')


def lock_participants(session, sender_id, recipient_id):
    if sender_id == recipient_id:
        raise HTTPException(404, 'This person is unavailable.')
    ids = (sender_id, recipient_id)
    # Match the account row locks used for deletion, blocking and privacy changes.
    if session.get_bind().dialect.name == 'sqlite':
        session.execute(update(User).where(User.id.in_(ids)).values(id=User.id),
                        execution_options={'synchronize_session': False})
    locked = list(session.scalars(select(User.id).where(User.id.in_(ids)).order_by(User.id)
                                  .with_for_update(key_share=True)))
    if len(locked) != 2:
        raise HTTPException(404, 'This person is unavailable.')


@router.get('/people', dependencies=[Depends(guard)])
def search_people(response: Response, q: Annotated[str, Query(min_length=2, max_length=80)],
                  user: User = Depends(current_user), session: Session = Depends(db)):
    response.headers.update(NO_STORE)
    query = q.strip()
    if len(query) < 2 or any(not character.isprintable() for character in query):
        return []
    # Search only public display names. Email is never searched or serialized.
    candidate_ids = list(session.scalars(select(User.id)
                         .where(User.id != user.id, User.name.icontains(query, autoescape=True))
                         .order_by(func.lower(User.name), User.id).limit(150)))
    visible = creator.discovery_owners(session, user, creator.prefs_for(session, user), candidate_ids)
    return [person_receipt(visible[person_id]) for person_id in candidate_ids if person_id in visible][:20]


@router.get('/conversations')
def conversations(response: Response, user: User = Depends(current_user), session: Session = Depends(db)):
    response.headers.update(NO_STORE)
    peer_id = case((InboxMessage.sender_id == user.id, InboxMessage.recipient_id),
                   else_=InboxMessage.sender_id)
    latest = (select(peer_id.label('peer_id'), func.max(InboxMessage.id).label('message_id'))
              .where(involving(user.id)).group_by(peer_id).subquery())
    mine = creator.prefs_for(session, user)
    rows = session.execute(select(InboxMessage, User, creator.CreatorPreferences)
        .join(latest, latest.c.message_id == InboxMessage.id)
        .join(User, User.id == latest.c.peer_id)
        .outerjoin(AdminUserState, AdminUserState.user_id == User.id)
        .outerjoin(creator.CreatorPreferences, creator.CreatorPreferences.owner_id == User.id)
        .where(or_(AdminUserState.user_id.is_(None), AdminUserState.status == 'active'),
               User.id.not_in(mine['blocked_user_ids']), User.name.not_in(mine['blocked_creators']))
        .order_by(InboxMessage.id.desc()).limit(200))
    output = []
    for message, peer, preferences in rows:
        theirs = creator.PreferencesInput(**preferences.data) if preferences else creator.PreferencesInput()
        if user.id in theirs.blocked_user_ids or user.name in theirs.blocked_creators:
            continue
        output.append({'person': person_receipt(peer), 'last_message': message_receipt(message)})
    return output


@router.get('/conversations/{peer_id}')
def conversation(peer_id: PositiveId, response: Response,
                 before: Annotated[int | None, Query(ge=1, le=2147483647)] = None,
                 user: User = Depends(current_user), session: Session = Depends(db)):
    response.headers.update(NO_STORE)
    peer = conversation_peer(session, user, peer_id)
    statement = select(InboxMessage).where(between(user.id, peer_id))
    if before is not None:
        statement = statement.where(InboxMessage.id < before)
    rows = list(session.scalars(statement.order_by(InboxMessage.id.desc()).limit(PAGE_SIZE + 1)))
    page = rows[:PAGE_SIZE]
    return {'person': person_receipt(peer), 'messages': [message_receipt(row) for row in reversed(page)],
            'next_before': page[-1].id if len(rows) > PAGE_SIZE else None}


@router.post('/conversations/{peer_id}', status_code=201, dependencies=[Depends(guard)])
def send_message(peer_id: PositiveId, data: MessageInput, response: Response,
                 user: User = Depends(current_user), session: Session = Depends(db)):
    response.headers.update(NO_STORE)
    lock_participants(session, user.id, peer_id)
    enforce_account_active(session, user)
    conversation_peer(session, user, peer_id)
    request_id = str(data.request_id)
    existing = session.scalar(select(InboxMessage)
                              .where(InboxMessage.sender_id == user.id, InboxMessage.request_id == request_id))
    if existing is not None:
        if existing.recipient_id != peer_id or existing.body != data.body:
            raise HTTPException(409, 'That message was already submitted with different details.')
        response.status_code = 200
        return message_receipt(existing)
    now = datetime.now(timezone.utc)
    sent = session.scalar(select(func.count()).select_from(InboxMessage)
                         .where(InboxMessage.sender_id == user.id, InboxMessage.created_at >= now - timedelta(days=1)))
    if sent >= DAILY_SEND_LIMIT:
        raise HTTPException(429, 'You reached today’s message limit. Try again later.')
    row = InboxMessage(sender_id=user.id, recipient_id=peer_id, request_id=request_id,
                       body=data.body, created_at=now)
    session.add(row)
    session.flush()
    receipt = message_receipt(row)
    session.commit()
    return receipt


@router.post('/messages/{message_id}/report', dependencies=[Depends(guard)])
def report_message(message_id: PositiveId, data: MessageText, response: Response,
                   user: User = Depends(current_user), session: Session = Depends(db)):
    from inbox_feedback import record_message_report
    response.headers.update(NO_STORE)
    source = session.scalar(select(InboxMessage)
                           .where(InboxMessage.id == message_id, InboxMessage.recipient_id == user.id))
    if source is None:
        raise HTTPException(404, 'Message not found.')
    lock_participants(session, source.sender_id, user.id)
    enforce_account_active(session, user)
    source = session.get(InboxMessage, message_id, populate_existing=True)
    if source is None or source.recipient_id != user.id:
        raise HTTPException(404, 'Message not found.')
    receipt = record_message_report(session, user, source, data.body)
    session.commit()
    return receipt


def export_inbox_data(session, owner_id):
    from inbox_feedback import export_feedback
    return {
        'messages': [message_receipt(row) | {'recipient_id': row.recipient_id}
                     for row in session.scalars(select(InboxMessage).where(involving(owner_id)).order_by(InboxMessage.id))],
        'feedback': export_feedback(session, owner_id),
    }


def delete_inbox_data(session, owner_id):
    from inbox_feedback import InboxFeedback
    session.execute(delete(InboxFeedback)
                    .where(or_(InboxFeedback.owner_id == owner_id, InboxFeedback.reported_sender_id == owner_id)))
    session.execute(delete(InboxMessage).where(involving(owner_id)))
