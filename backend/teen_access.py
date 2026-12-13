"""Privacy defaults for existing accounts and signed-in public viewers."""
from fastapi import Depends, HTTPException, Request
from sqlalchemy.orm import Session

from age_policy import is_restricted
from app import User, current_user, db

PRIVATE_PRIVACY = {
    'profile_visibility': 'private',
    'discoverable': False,
    'personalized_feeds': False,
    'marketing_emails': False,
}


def restricted_account(session: Session, user_id: int) -> bool:
    user = session.get(User, user_id)
    return user is not None and is_restricted(session, user)


def enforce_known_viewer(request: Request, session: Session = Depends(db)) -> None:
    # Honor moderation and suspension checks on authenticated public requests.
    if request.headers.get('authorization') is not None or request.cookies.get('ziipa_session'):
        try:
            current_user(request, session)
        except HTTPException as error:
            if error.status_code != 401:
                raise
