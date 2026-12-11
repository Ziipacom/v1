"""Server-side private-workspace allowlist for age-restricted accounts."""
import re

from fastapi import Depends, HTTPException, Request
from sqlalchemy.orm import Session

from age_policy import is_restricted
from app import User, current_user, db

PRIVATE_MESSAGE = 'This feature is unavailable for this account. You can still use private Studio and account tools.'
PRIVATE_PRIVACY = {
    'profile_visibility': 'private',
    'discoverable': False,
    'personalized_feeds': False,
    'marketing_emails': False,
}
_UUID = r'[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}'
_PROVIDER = r'(?:bluesky|facebook|instagram|tiktok|twitch|youtube)'

_EXACT = {
    'GET': frozenset({
        '/api/me', '/api/account/privacy', '/api/account/export',
        '/api/creator/bootstrap', '/api/creator/config', '/api/creator/profile',
        '/api/inbox/feedback', '/api/notifications/devices',
    }),
    'POST': frozenset({
        '/api/auth/confirm-age', '/api/auth/logout', '/api/mobile/auth/logout',
        '/api/account/privacy', '/api/account/delete', '/api/inbox/feedback',
        '/api/creator/profile', '/api/creator/preferences', '/api/creator/items',
        '/api/creator/media', '/api/creator/media/presign', '/api/creator/gallery/disable',
        '/api/safety/block', '/api/safety/reports', '/api/notifications/devices/revoke-current',
    }),
}

_RESOURCE_PATHS = {
    'GET': (
        re.compile(rf'/api/creator/(?:items|media|profile-images)/{_UUID}'),
    ),
    'POST': (
        re.compile(rf'/api/creator/items/{_UUID}'),
        re.compile(rf'/api/creator/media/{_UUID}/complete'),
        re.compile(rf'/api/live/streams/{_UUID}/end'),
        re.compile(rf'/api/social/{_PROVIDER}/disconnect'),
        re.compile(rf'/api/publishing/connections/{_PROVIDER}/disconnect'),
        re.compile(rf'/api/web3/wallets/{_UUID}/unlink'),
        re.compile(rf'/api/os/calendar/connections/(?:device/)?{_UUID}/disconnect'),
        re.compile(r'/api/inbox/messages/[1-9][0-9]{0,9}/report'),
    ),
    'DELETE': (
        re.compile(rf'/api/creator/items/{_UUID}'),
        re.compile(rf'/api/notifications/devices/{_UUID}'),
    ),
}


def restricted_account(session: Session, user_id: int) -> bool:
    user = session.get(User, user_id)
    return user is not None and is_restricted(session, user)


def enforce_known_viewer(request: Request, session: Session = Depends(db)) -> None:
    # Public web permalinks are also used by signed-out visitors. A valid
    # restricted Ziipa session must not be accepted on those same routes.
    if request.headers.get('authorization') is not None or request.cookies.get('ziipa_session'):
        try:
            current_user(request, session)
        except HTTPException as error:
            if error.status_code != 401:
                raise


def enforce_teen_access(request: Request, session: Session, user: User) -> None:
    if not is_restricted(session, user):
        return
    method, path = request.method, request.scope['path']
    raw_path = request.scope.get('raw_path')
    canonical = raw_path is None or raw_path == path.encode('utf-8')
    if canonical and (path in _EXACT.get(method, ()) or any(
            route.fullmatch(path) for route in _RESOURCE_PATHS.get(method, ()))):
        return
    raise HTTPException(403, PRIVATE_MESSAGE)
