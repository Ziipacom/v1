"""Bounded comment threads and private activity; no user text in push payloads."""
from datetime import datetime, timezone

from fastapi import HTTPException
from sqlalchemy import delete, func, or_, select, tuple_, update

from app import User
from creator import (CommentActivity, CreatorComment, CreatorCommentLike, CreatorItem,
                     CreatorPreferences, PreferencesInput, assert_visible, prefs_for)


def stamp(value):
    return value.replace(tzinfo=value.tzinfo or timezone.utc).isoformat() if value else None


def read_context(session, viewer, rows, *, extra_owners=()):
    """One-request metadata snapshot; never reused between reads or dispatches."""
    from admin_services import AdminCommentState, AdminUserState
    from age_policy import restricted_user_ids
    indexed = {row.id: row for row in rows}
    parents = {row.parent_id for row in rows if row.parent_id} - indexed.keys()
    if parents:
        indexed.update({row.id: row for row in session.scalars(select(CreatorComment).where(CreatorComment.id.in_(parents)))})
    owner_ids = {viewer.id, *extra_owners, *(row.owner_id for row in indexed.values())}
    users = {row.id: row for row in session.scalars(select(User).where(User.id.in_(owner_ids)))}
    preferences = {row.owner_id: row for row in session.scalars(select(CreatorPreferences).where(CreatorPreferences.owner_id.in_(owner_ids)))}
    suspended = set(session.scalars(select(AdminUserState.user_id).where(AdminUserState.user_id.in_(owner_ids), AdminUserState.status != 'active')))
    hidden = set(session.scalars(select(AdminCommentState.comment_id).where(AdminCommentState.comment_id.in_(indexed), AdminCommentState.hidden == True)))
    return {'comments': indexed, 'users': users, 'active': users.keys() - suspended,
            'restricted': restricted_user_ids(session, owner_ids),
            'prefs': {uid: PreferencesInput(**preferences[uid].data).model_dump() if uid in preferences else PreferencesInput().model_dump() for uid in users},
            'preference_rows': preferences, 'hidden': hidden, 'avatars': {}, 'items': {}, 'item_visibility': {}}


def unblocked(session, first_id, second_id, context=None, *, staff_feedback=False):
    """Comments on public posts do not make a private profile public."""
    from admin_services import account_is_active
    first, second = ((context['users'].get(first_id), context['users'].get(second_id)) if context else
                     (session.get(User, first_id), session.get(User, second_id)))
    active = (first_id in context['active'] and second_id in context['active']) if context else (account_is_active(session, first_id) and account_is_active(session, second_id))
    if not first or not second or not active:
        return False
    if not staff_feedback:
        from age_policy import restricted_user_ids
        restricted = context['restricted'] if context else restricted_user_ids(session, (first_id, second_id))
        if first_id in restricted or second_id in restricted:
            return False
    a, b = (context['prefs'][first_id], context['prefs'][second_id]) if context else (prefs_for(session, first), prefs_for(session, second))
    return (second_id not in a['blocked_user_ids'] and first_id not in b['blocked_user_ids']
            and second.name not in a['blocked_creators'] and first.name not in b['blocked_creators'])


def require_item(session, item_id, viewer):
    assert_visible(item_id, session, viewer)
    item = session.get(CreatorItem, item_id, populate_existing=True)
    if item:
        from admin_services import enforce_content_visible
        enforce_content_visible(session, item, viewer.id)
    return item


def visible_comment(session, row, viewer, *, check_parent=True, context=None):
    from admin_services import comment_is_visible
    if not row or not unblocked(session, row.owner_id, viewer.id, context) or (row.id in context['hidden'] if context else not comment_is_visible(session, row.id)):
        return False
    prefs = context['prefs'][viewer.id] if context else prefs_for(session, viewer)
    if any(word.strip() and word.lower() in row.body.lower() for word in prefs['muted_words']):
        return False
    if row.parent_id:
        if not check_parent:
            return False  # fail closed on corrupted deeper or cyclic legacy rows
        parent = context['comments'].get(row.parent_id) if context else session.get(CreatorComment, row.parent_id, populate_existing=True)
        if not parent or parent.item_id != row.item_id or not visible_comment(session, parent, viewer, check_parent=False, context=context):
            return False
    return True


def require_comment(session, item_id, comment_id, viewer):
    require_item(session, item_id, viewer)
    row = session.get(CreatorComment, comment_id, populate_existing=True)
    if not row or row.item_id != item_id or not visible_comment(session, row, viewer):
        raise HTTPException(404, 'Comment not found')
    return row


def serialize_comment(session, row, viewer, *, replies_count=0, context=None):
    owner = context['users'][row.owner_id] if context else session.get(User, row.owner_id)
    # Only the existing access-checked Ziipa image route may supply avatars.
    from creator import _profile_state, account_allows_view, profile_for
    if not context or owner.id not in context['avatars']:
        preferences = context['preference_rows'].get(owner.id) if context else session.get(CreatorPreferences, owner.id)
        profile = _profile_state(preferences)
        avatar = profile.get('avatar_media_id')
        if avatar:
            avatar = profile_for(session, owner).get('avatar_media_id') if account_allows_view(session, owner.id, viewer.id) else None
        if context is not None:
            context['avatars'][owner.id] = avatar
    else:
        avatar = context['avatars'][owner.id]
    likes_count = context['likes'].get(row.id, 0) if context and 'likes' in context else session.scalar(select(func.count()).select_from(CreatorCommentLike).where(CreatorCommentLike.comment_id == row.id))
    liked = row.id in context['liked'] if context and 'liked' in context else session.get(CreatorCommentLike, (row.id, viewer.id)) is not None
    return {'id': row.id, 'body': row.body, 'creator': owner.name, 'creator_id': owner.id,
            'creator_avatar_url': f'/api/creator/profile-images/{owner.id}/{avatar}' if avatar else None,
            'created_at': stamp(row.created_at), 'parent_id': row.parent_id,
            'likes_count': likes_count,
            'liked': liked, 'replies_count': replies_count}


def list_comments(session, item_id, viewer):
    require_item(session, item_id, viewer)
    # Bound the scan even when moderation/muting hides many recent rows.
    candidates = list(session.scalars(select(CreatorComment).where(CreatorComment.item_id == item_id)
        .order_by(CreatorComment.created_at.desc(), CreatorComment.id.desc()).limit(500)))
    context = read_context(session, viewer, candidates)
    rows = []
    for row in candidates:
        if visible_comment(session, row, viewer, context=context):
            rows.append(row)
        if len(rows) == 100:
            break
    selected = {row.id: row for row in rows}
    for row in rows:
        if row.parent_id and row.parent_id not in selected:
            selected[row.parent_id] = context['comments'][row.parent_id]
    context['likes'] = dict(session.execute(select(CreatorCommentLike.comment_id, func.count()).where(
        CreatorCommentLike.comment_id.in_(selected)).group_by(CreatorCommentLike.comment_id)).all())
    context['liked'] = set(session.scalars(select(CreatorCommentLike.comment_id).where(
        CreatorCommentLike.comment_id.in_(selected), CreatorCommentLike.owner_id == viewer.id)))
    counts = {}
    for row in selected.values():
        if row.parent_id:
            counts[row.parent_id] = counts.get(row.parent_id, 0) + 1
    return [serialize_comment(session, row, viewer, replies_count=counts.get(row.id, 0), context=context)
            for row in sorted(selected.values(), key=lambda row: (stamp(row.created_at), row.id), reverse=True)]


def activity_visible(session, activity, context=None):
    if not activity or activity.owner_id == activity.actor_id:
        return False
    recipient = context['users'].get(activity.owner_id) if context else session.get(User, activity.owner_id)
    if not recipient or not unblocked(session, activity.owner_id, activity.actor_id, context):
        return False
    if context is not None and activity.item_id not in context['items']:
        context['items'][activity.item_id] = session.get(CreatorItem, activity.item_id, populate_existing=True)
    item = context['items'].get(activity.item_id) if context else session.get(CreatorItem, activity.item_id, populate_existing=True)
    if not item or item.visibility != 'published':
        return False
    if context is None or item.id not in context['item_visibility']:
        try:
            require_item(session, item.id, recipient)
            # A creator's moderation access never exposes hidden activity.
            from admin_services import AdminContentState
            moderation = session.get(AdminContentState, item.id, populate_existing=True)
            item_visible = not (moderation and moderation.hidden)
        except HTTPException:
            item_visible = False
        if context is not None:
            context['item_visibility'][item.id] = item_visible
    else:
        item_visible = context['item_visibility'][item.id]
    if not item_visible:
        return False
    # A creator's own moderation access must never expose hidden activity.
    comment = context['comments'].get(activity.comment_id) if context else session.get(CreatorComment, activity.comment_id, populate_existing=True)
    if not comment or comment.item_id != item.id or not visible_comment(session, comment, recipient, context=context):
        return False
    if activity.kind == 'like':
        liked = ((comment.id, activity.actor_id) in context['active_likes']) if context and 'active_likes' in context else session.get(CreatorCommentLike, (comment.id, activity.actor_id), populate_existing=True) is not None
        return comment.owner_id == activity.owner_id and liked
    if activity.actor_id != comment.owner_id:
        return False
    if activity.owner_id == item.owner_id:
        return True
    parent = (context['comments'].get(comment.parent_id) if context else session.get(CreatorComment, comment.parent_id)) if comment.parent_id else None
    return bool(activity.kind == 'reply' and parent and parent.owner_id == activity.owner_id)


def activity_receipt(session, row, context=None):
    item = context['items'][row.item_id] if context else session.get(CreatorItem, row.item_id)
    comment = context['comments'][row.comment_id] if context else session.get(CreatorComment, row.comment_id)
    return {'id': row.id, 'kind': row.kind, 'item_id': row.item_id,
            'category': item.data.get('category', 'video'), 'comment_id': row.comment_id,
            'parent_id': comment.parent_id, 'created_at': stamp(row.created_at), 'opened_at': stamp(row.opened_at)}


def record_activity(session, item, comment, actor_id, kind, recipients):
    if not item or item.visibility != 'published':
        return
    for owner_id in sorted(set(recipients) - {None, actor_id}):
        previous = session.scalar(select(CommentActivity).where(CommentActivity.owner_id == owner_id,
            CommentActivity.actor_id == actor_id, CommentActivity.comment_id == comment.id, CommentActivity.kind == kind))
        if previous:
            continue  # retry/re-like cannot create a second activity or push
        row = CommentActivity(owner_id=owner_id, actor_id=actor_id, item_id=item.id, comment_id=comment.id, kind=kind)
        if not activity_visible(session, row):
            continue
        session.add(row)
        session.flush()
        from notification_services import enqueue_notification
        enqueue_notification(session, owner_id, 'comments', row.id)


def wake():
    from media_workflows import notify_workflows
    notify_workflows()


def lock_participants(session, actor_id, item_id, comment_id=None):
    """Acquire the enqueue lock before the shared rewards lock, in one order.

    The first reads identify immutable owners only. Callers must recheck current
    item/comment visibility after these locks; no pre-lock authorization is used
    to write or notify. A missing recipient is handled by those fresh checks.
    """
    owners = {actor_id}
    item_owner = session.scalar(select(CreatorItem.owner_id).where(CreatorItem.id == item_id))
    if item_owner is not None:
        owners.add(item_owner)
    if comment_id:
        comment_owner = session.scalar(select(CreatorComment.owner_id).where(
            CreatorComment.id == comment_id, CreatorComment.item_id == item_id))
        if comment_owner is not None:
            owners.add(comment_owner)
    # Plain FOR UPDATE matches notification_services.owner_lock. PostgreSQL
    # sorts rows before LockRows, so concurrent participants use the same order.
    locked = set(session.scalars(select(User.id).where(User.id.in_(owners)).order_by(User.id).with_for_update()))
    if actor_id not in locked:
        raise HTTPException(404, 'Account no longer exists')
    from admin_services import enforce_account_active
    enforce_account_active(session, actor_id)


def create_comment(session, item_id, data, actor):
    from media_rewards import lock_user, award_comment_reward
    lock_participants(session, actor.id, item_id, str(data.parent_id) if data.parent_id else None)
    lock_user(session, actor)
    item = require_item(session, item_id, actor)
    parent = require_comment(session, item_id, str(data.parent_id), actor) if data.parent_id else None
    if parent and parent.parent_id:
        raise HTTPException(422, 'Reply to the original comment in this thread.')
    row = CreatorComment(owner_id=actor.id, item_id=item_id, body=data.body.strip(), parent_id=parent.id if parent else None)
    session.add(row)
    session.flush()
    award_comment_reward(session, actor, item, row)
    if parent:
        record_activity(session, item, row, actor.id, 'reply', [parent.owner_id])
    if item and (not parent or item.owner_id != parent.owner_id):
        record_activity(session, item, row, actor.id, 'comment', [item.owner_id])
    session.commit()
    receipt = serialize_comment(session, row, actor)
    wake()
    return receipt


def set_comment_like(session, item_id, comment_id, liked, actor):
    from media_rewards import lock_user
    lock_participants(session, actor.id, item_id, comment_id)
    lock_user(session, actor)
    comment = require_comment(session, item_id, comment_id, actor)
    row = session.get(CreatorCommentLike, (comment.id, actor.id))
    if liked and row is None:
        session.add(CreatorCommentLike(comment_id=comment.id, owner_id=actor.id))
        session.flush()
        record_activity(session, session.get(CreatorItem, item_id), comment, actor.id, 'like', [comment.owner_id])
    elif not liked and row is not None:
        session.delete(row)
    session.commit()
    receipt = serialize_comment(session, comment, actor)
    wake()
    return receipt


def list_activity(session, viewer):
    if not viewer:
        return []
    candidates = list(session.scalars(select(CommentActivity).where(CommentActivity.owner_id == viewer.id)
        .order_by(CommentActivity.created_at.desc(), CommentActivity.id.desc()).limit(500)))
    ids = {row.comment_id for row in candidates}
    context = read_context(session, viewer, list(session.scalars(select(CreatorComment).where(CreatorComment.id.in_(ids)))),
                           extra_owners={row.actor_id for row in candidates})
    pairs = [(row.comment_id, row.actor_id) for row in candidates if row.kind == 'like']
    context['active_likes'] = set(session.execute(select(CreatorCommentLike.comment_id, CreatorCommentLike.owner_id).where(
        tuple_(CreatorCommentLike.comment_id, CreatorCommentLike.owner_id).in_(pairs))).all()) if pairs else set()
    rows = []
    for row in candidates:
        if activity_visible(session, row, context):
            rows.append(activity_receipt(session, row, context))
        if len(rows) == 100:
            break
    return rows


def open_activity(session, activity_id, viewer):
    row = session.get(CommentActivity, activity_id, populate_existing=True)
    if not row or row.owner_id != viewer.id or not activity_visible(session, row):
        raise HTTPException(404, 'Activity not found')
    session.execute(update(CommentActivity).where(CommentActivity.id == row.id,
        CommentActivity.owner_id == viewer.id, CommentActivity.opened_at.is_(None)).values(opened_at=datetime.now(timezone.utc)))
    session.commit()
    session.refresh(row)
    return activity_receipt(session, row)


def push_activity_visible(session, delivery):
    from notification_services import NotificationEvent
    event = session.get(NotificationEvent, delivery.event_id, populate_existing=True)
    row = session.get(CommentActivity, event.event_id, populate_existing=True) if event else None
    return bool(event and event.owner_id == delivery.owner_id and event.category == 'comments'
                and row and row.owner_id == delivery.owner_id and activity_visible(session, row))


def delete_comments(session, identifiers):
    # Explicit cleanup also supports existing SQLite fixtures without FK pragmas.
    identifiers = list(identifiers)
    if not identifiers:
        return
    children = list(session.scalars(select(CreatorComment.id).where(CreatorComment.parent_id.in_(identifiers))))
    all_ids = list(set(identifiers + children))
    session.execute(delete(CommentActivity).where(CommentActivity.comment_id.in_(all_ids)))
    session.execute(delete(CreatorCommentLike).where(CreatorCommentLike.comment_id.in_(all_ids)))
    if children:
        session.execute(delete(CreatorComment).where(CreatorComment.id.in_(children)))
    session.execute(delete(CreatorComment).where(CreatorComment.id.in_(identifiers)))


def delete_item_comments(session, item_id):
    delete_comments(session, session.scalars(select(CreatorComment.id).where(CreatorComment.item_id == item_id)))


def delete_account_comments(session, owner_id, item_ids):
    session.execute(delete(CommentActivity).where(or_(CommentActivity.owner_id == owner_id, CommentActivity.actor_id == owner_id)))
    session.execute(delete(CreatorCommentLike).where(CreatorCommentLike.owner_id == owner_id))
    delete_comments(session, session.scalars(select(CreatorComment.id).where(
        or_(CreatorComment.owner_id == owner_id, CreatorComment.item_id.in_(item_ids)))))
