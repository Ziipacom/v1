"""Recipient-owned in-app activity, independently of device/push enrollment."""
from datetime import datetime, timezone

from fastapi import HTTPException
from sqlalchemy import select, update

from app import User
from notification_services import NotificationActivity

SYSTEM_KINDS = ('calendar', 'recordings', 'campaigns')


def active(session, owner_id):
    from admin_services import account_is_active
    return account_is_active(session, owner_id)


def feedback_staff(session):
    from admin_services import AdminOwner, AdminUserState, require_permission
    ids = set(session.scalars(select(AdminUserState.user_id).where(
        AdminUserState.role.in_(('admin', 'moderator')), AdminUserState.status == 'active')))
    owner = session.get(AdminOwner, 1, populate_existing=True)
    if owner:
        ids.add(owner.user_id)
    output = []
    for identifier in sorted(ids):
        person = session.get(User, identifier)
        if not person or not active(session, identifier):
            continue
        try:
            require_permission(session, person, 'reports.read')
        except HTTPException:
            continue
        output.append(identifier)
    return output


def visible(session, row, context=None):
    def source(model, identifier):
        key = (model, identifier)
        if context is None:
            return session.get(model, identifier, populate_existing=True)
        if key not in context['sources']:
            context['sources'][key] = session.get(model, identifier, populate_existing=True)
        return context['sources'][key]
    if not row or not (row.owner_id in context['active'] if context else active(session, row.owner_id)):
        return False
    if row.actor_id is not None:
        from comment_services import unblocked
        if row.actor_id == row.owner_id or not unblocked(
                session, row.actor_id, row.owner_id, context,
                staff_feedback=row.kind in ('feedback', 'feedback_reply')):
            return False
    if row.kind == 'message':
        from inbox_api import InboxMessage, conversation_peer
        try:
            message = source(InboxMessage, int(row.source_id))
        except ValueError:
            return False
        if not message or message.recipient_id != row.owner_id or message.sender_id != row.actor_id:
            return False
        if context is None or message.sender_id not in context['peers']:
            try:
                conversation_peer(session, session.get(User, row.owner_id), message.sender_id)
                allowed = True
            except HTTPException:
                allowed = False
            if context is not None:
                context['peers'][message.sender_id] = allowed
        else:
            allowed = context['peers'][message.sender_id]
        return allowed
    if row.kind in ('feedback', 'feedback_reply'):
        from inbox_feedback import InboxFeedback
        source_id, _, version = row.source_id.partition(':')
        feedback = source(InboxFeedback, source_id)
        if not feedback:
            return False
        if row.kind == 'feedback':
            if feedback.owner_id != row.actor_id:
                return False
            from admin_services import require_permission
            if context is None or 'feedback_read' not in context:
                try:
                    require_permission(session, session.get(User, row.owner_id), 'reports.read')
                    allowed = True
                except HTTPException:
                    allowed = False
                if context is not None:
                    context['feedback_read'] = allowed
            else:
                allowed = context['feedback_read']
            return allowed
        return (feedback.owner_id == row.owner_id and bool(feedback.staff_reply)
                and version.isdecimal() and int(version) <= feedback.version)
    if row.kind == 'calendar':
        from calendar_services import CalendarOccurrence, CalendarEvent
        occurrence = source(CalendarOccurrence, row.source_id)
        event = source(CalendarEvent, occurrence.event_id) if occurrence else None
        return bool(occurrence and event and occurrence.owner_id == event.owner_id == row.owner_id
                    and occurrence.status == 'reminder_ready' and event.status == 'active'
                    and occurrence.event_revision == event.revision)
    if row.kind == 'recordings':
        from live_recordings import LiveRecording
        recording = source(LiveRecording, row.source_id)
        return bool(recording and recording.owner_id == row.owner_id and recording.status == 'ready')
    if row.kind == 'campaigns':
        from creation_campaigns import CreationCampaign
        campaign = source(CreationCampaign, row.source_id)
        return bool(campaign and campaign.owner_id == row.owner_id and campaign.status == 'completed')
    return False


def receipt(row):
    def stamp(value):
        return value.replace(tzinfo=value.tzinfo or timezone.utc).isoformat() if value else None
    return {'id': row.id, 'kind': row.kind, 'created_at': stamp(row.created_at),
            'opened_at': stamp(row.opened_at), **({'peer_id': row.actor_id} if row.kind == 'message' else {})}


def record(session, owner_id, kind, source_id, *, actor_id=None):
    previous = session.scalar(select(NotificationActivity).where(NotificationActivity.owner_id == owner_id,
        NotificationActivity.kind == kind, NotificationActivity.source_id == str(source_id)))
    if previous:
        return previous
    row = NotificationActivity(owner_id=owner_id, actor_id=actor_id, kind=kind, source_id=str(source_id))
    if not visible(session, row):
        return None
    session.add(row)
    session.flush()
    return row


def record_system(session, owner_id, kind, source_id):
    if kind in SYSTEM_KINDS:
        # Source producers hold their normal owner/job locks. Do not infer a
        # source or backfill old receipts merely because push was enabled later.
        record(session, owner_id, kind, str(source_id))


def record_message(session, message):
    row = record(session, message.recipient_id, 'message', str(message.id), actor_id=message.sender_id)
    if row:
        from notification_services import enqueue_notification
        return enqueue_notification(session, message.recipient_id, 'messages', row.id).get('queued', 0) > 0
    return False


def record_feedback(session, feedback):
    # Staff read permission is checked both here and again when activity is read.
    # In-app only: do not acquire cross-account push locks while the feedback
    # writer already holds the creator/reward lock order.
    for identifier in feedback_staff(session):
        record(session, identifier, 'feedback', feedback.id, actor_id=feedback.owner_id)


def record_feedback_reply(session, feedback, actor_id):
    record(session, feedback.owner_id, 'feedback_reply', f'{feedback.id}:{feedback.version}', actor_id=actor_id)


def list_activity(session, viewer):
    if not viewer or not active(session, viewer.id):
        return []
    candidates = list(session.scalars(select(NotificationActivity).where(NotificationActivity.owner_id == viewer.id)
        .order_by(NotificationActivity.created_at.desc(), NotificationActivity.id.desc()).limit(300)))
    from comment_services import read_context
    context = read_context(session, viewer, [], extra_owners={row.actor_id for row in candidates if row.actor_id is not None})
    context.update(sources={}, peers={})
    from inbox_api import InboxMessage
    from inbox_feedback import InboxFeedback
    from calendar_services import CalendarOccurrence, CalendarEvent
    from live_recordings import LiveRecording
    from creation_campaigns import CreationCampaign
    models = {'message': InboxMessage, 'feedback': InboxFeedback, 'feedback_reply': InboxFeedback,
              'calendar': CalendarOccurrence, 'recordings': LiveRecording, 'campaigns': CreationCampaign}
    for model in set(models.values()):
        ids = {int(row.source_id) if row.kind == 'message' else row.source_id.partition(':')[0]
               for row in candidates if models.get(row.kind) is model}
        if ids:
            context['sources'].update({(model, value): None for value in ids})
            context['sources'].update({(model, row.id): row for row in session.scalars(select(model).where(model.id.in_(ids)))})
    event_ids = {row.event_id for (model, _), row in context['sources'].items() if model is CalendarOccurrence and row}
    if event_ids:
        context['sources'].update({(CalendarEvent, value): None for value in event_ids})
        context['sources'].update({(CalendarEvent, row.id): row for row in session.scalars(select(CalendarEvent).where(CalendarEvent.id.in_(event_ids)))})
    rows = []
    for row in candidates:
        if visible(session, row, context):
            rows.append(receipt(row))
        if len(rows) == 100:
            break
    return rows


def open_activity(session, identifier, viewer):
    row = session.get(NotificationActivity, identifier, populate_existing=True)
    if not row or row.owner_id != viewer.id or not visible(session, row):
        raise HTTPException(404, 'Activity not found')
    session.execute(update(NotificationActivity).where(NotificationActivity.id == row.id,
        NotificationActivity.owner_id == viewer.id, NotificationActivity.opened_at.is_(None))
        .values(opened_at=datetime.now(timezone.utc)))
    session.commit(); session.refresh(row)
    return receipt(row)


def mark_message_activity_opened(session, owner_id, peer_id, through_id):
    from inbox_api import InboxMessage
    from sqlalchemy import String, cast
    message_ids = select(cast(InboxMessage.id, String)).where(InboxMessage.recipient_id == owner_id,
        InboxMessage.sender_id == peer_id, InboxMessage.id <= through_id)
    session.execute(update(NotificationActivity).where(NotificationActivity.owner_id == owner_id,
        NotificationActivity.actor_id == peer_id, NotificationActivity.kind == 'message',
        NotificationActivity.source_id.in_(message_ids), NotificationActivity.opened_at.is_(None))
        .values(opened_at=datetime.now(timezone.utc)))


def push_visible(session, delivery):
    from notification_services import NotificationEvent
    event = session.get(NotificationEvent, delivery.event_id, populate_existing=True)
    if not event or event.owner_id != delivery.owner_id or event.category != delivery.category:
        return False
    if delivery.category == 'messages':
        row = session.get(NotificationActivity, event.event_id, populate_existing=True)
        return bool(row and row.owner_id == delivery.owner_id and row.kind == 'message'
                    and row.opened_at is None and visible(session, row))
    if delivery.category in SYSTEM_KINDS:
        row = session.scalar(select(NotificationActivity).where(NotificationActivity.owner_id == delivery.owner_id,
            NotificationActivity.kind == delivery.category, NotificationActivity.source_id == event.event_id))
        # Existing generic system deliveries predate in-app activity. Preserve
        # their receipt/dispatch contract; new linked sources are revalidated.
        return row is None or visible(session, row)
    return False
