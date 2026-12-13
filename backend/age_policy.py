"""Private registration and account age attestations."""
from collections.abc import Iterable
from datetime import date, datetime, timezone
import re
from typing import Literal

from fastapi import HTTPException
from pydantic import BaseModel, ConfigDict, Field, SecretStr, field_validator
from sqlalchemy import select
from sqlalchemy.exc import IntegrityError


ELIGIBILITY_CONTRACT = 'eligibility-v2'
ELIGIBILITY_POLICY_VERSION = '2026-12-12'
LEGACY_ADULT_POLICY_VERSION = '2026-08-31'
AgeBand = Literal['13-15', '16-17', '18+']
AccessBand = Literal['13-15', '16-17', '18+', 'unknown']


class RegistrationNotice(BaseModel):
    """The submit button accepts the displayed policy. It is not an age attestation."""
    model_config = ConfigDict(extra='forbid', hide_input_in_errors=True)

    eligibility_contract: Literal['registration-notice-v1']
    policy_version: Literal['2026-12-12']


class EligibilityInput(BaseModel):
    model_config = ConfigDict(extra='forbid', hide_input_in_errors=True)

    eligibility_contract: Literal['eligibility-v2']
    date_of_birth: SecretStr = Field(min_length=10, max_length=10, json_schema_extra={'format': 'date'})
    accepted_policies: Literal[True]
    policy_version: Literal['2026-12-12']

    @field_validator('accepted_policies', mode='before')
    @classmethod
    def require_explicit_acceptance(cls, value):
        if value is not True:
            raise ValueError('Accept the current policies to continue.')
        return value


def registration_requirements():
    from app import settings

    return {
        'contract': ELIGIBILITY_CONTRACT,
        'policy_version': ELIGIBILITY_POLICY_VERSION,
        'minimum_age': 13 if settings.age_gate_enabled and settings.teen_registration_enabled else 18,
    }


def declared_band(data: EligibilityInput, *, today: date | None = None) -> AgeBand:
    """Evaluate the declared date without retaining it or returning it to a client."""
    value = data.date_of_birth.get_secret_value()
    try:
        if re.fullmatch(r'[0-9]{4}-[0-9]{2}-[0-9]{2}', value) is None:
            raise ValueError
        birthday = date.fromisoformat(value)
    except ValueError:
        raise HTTPException(422, 'Enter a valid date of birth in YYYY-MM-DD format.') from None

    today = today or datetime.now(timezone.utc).date()
    if birthday > today:
        raise HTTPException(422, 'Enter a valid date of birth in YYYY-MM-DD format.')
    age = today.year - birthday.year - ((today.month, today.day) < (birthday.month, birthday.day))
    if age < registration_requirements()['minimum_age']:
        raise HTTPException(403, 'You do not meet the current age requirement for Ziipa.')
    if age < 16:
        return '13-15'
    if age < 18:
        return '16-17'
    return '18+'


def signup_band(data) -> AgeBand | None:
    from app import settings

    if isinstance(data, RegistrationNotice):
        return None
    if isinstance(data, EligibilityInput):
        return declared_band(data)
    if settings.age_gate_enabled:
        raise HTTPException(409, 'Update Ziipa to complete the required age check before signing up.')
    return None


def record_registration(session, user, data, band):
    from mobile_api import NativeRegister, PolicyAcceptance

    if isinstance(data, RegistrationNotice):
        session.add(PolicyAcceptance(owner_id=user.id, version=data.policy_version))
    elif band is not None:
        add_attestation(session, user, band)
    elif isinstance(data, NativeRegister):
        session.add(PolicyAcceptance(owner_id=user.id, version=LEGACY_ADULT_POLICY_VERSION))


def access_band(session, user) -> AccessBand:
    from app import AccountAgeAttestation
    from mobile_api import PolicyAcceptance

    receipt = session.get(AccountAgeAttestation, user.id, populate_existing=True)
    if receipt:
        return receipt.age_band
    legacy = session.get(PolicyAcceptance, user.id, populate_existing=True)
    if legacy and legacy.version == LEGACY_ADULT_POLICY_VERSION:
        return '18+'
    return 'unknown'


def _restricted(band: AccessBand) -> bool:
    # Missing information never constitutes an adult attestation or a reason
    # to replace Discover. Preserve protections for previously declared teens.
    return band in ('13-15', '16-17')


def is_restricted(session, user) -> bool:
    return user.id in restricted_user_ids(session, (user.id,))


def restricted_user_ids(session, owner_ids: Iterable[int]) -> set[int]:
    """Keep previously hidden profiles private until their owner chooses to share.

    This is a visibility guard on historic data, never a viewer permission or
    a route check. A sign-in cannot publish a previously protected profile.
    """
    from app import AccountAgeAttestation
    from creator import CreatorPreferences

    identifiers = sorted(set(owner_ids))
    hidden = set()
    for start in range(0, len(identifiers), 500):
        rows = session.execute(select(AccountAgeAttestation.owner_id, CreatorPreferences.data)
            .outerjoin(CreatorPreferences, CreatorPreferences.owner_id == AccountAgeAttestation.owner_id)
            .where(AccountAgeAttestation.owner_id.in_(identifiers[start:start + 500]),
                   AccountAgeAttestation.age_band.in_(('13-15', '16-17'))))
        hidden.update(owner_id for owner_id, prefs in rows if not (prefs or {}).get('profile_audience_selected'))
    return hidden


def private_age_fields(session, user):
    band = access_band(session, user)
    return {'age_band': band, 'teen_restricted': _restricted(band)}


def add_attestation(session, user, band: AgeBand):
    from app import AccountAgeAttestation

    session.add(AccountAgeAttestation(
        owner_id=user.id, age_band=band, eligibility_contract=ELIGIBILITY_CONTRACT,
        policy_version=ELIGIBILITY_POLICY_VERSION,
    ))
    if band in ('13-15', '16-17'):
        from account_services import state_for
        from teen_access import PRIVATE_PRIVACY

        state = state_for(session, user)
        state.privacy = {**(state.privacy or {}), **PRIVATE_PRIVACY}


async def confirm_age(data: EligibilityInput, session, user):
    from app import User

    if session.scalar(select(User.id).where(User.id == user.id).with_for_update()) is None:
        raise HTTPException(404, 'Account not found.')
    if access_band(session, user) != 'unknown':
        raise HTTPException(409, 'This account already has an age attestation.')
    band = declared_band(data)
    if band in ('13-15', '16-17'):
        from live_api import close_frameworks_account_streams
        await close_frameworks_account_streams(user.id, session)
    try:
        add_attestation(session, user, band)
        session.commit()
    except IntegrityError:
        session.rollback()
        raise HTTPException(409, 'This account already has an age attestation.') from None
    return {'age_band': band, 'teen_restricted': _restricted(band)}
