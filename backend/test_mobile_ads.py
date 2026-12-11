from types import SimpleNamespace
from unittest.mock import Mock, call

import pytest

from app import AccountAgeAttestation, settings
from mobile_api import PolicyAcceptance, mobile_ads


def test_ads_switch_fails_closed_outside_production_and_per_platform(monkeypatch):
    user, session = SimpleNamespace(id=20), Mock()
    session.get.side_effect = [None, SimpleNamespace(version="2026-08-31")]
    monkeypatch.setattr(settings, "admob_android_serving", True)
    monkeypatch.setattr(settings, "admob_ios_serving", False)
    monkeypatch.setattr(settings, "environment", "development")
    assert mobile_ads("android", user, session) == {"enabled": False}
    monkeypatch.setattr(settings, "environment", "production")
    assert mobile_ads("ios", user, session) == {"enabled": False}
    session.get.assert_not_called()
    assert mobile_ads("android", user, session) == {"enabled": True}
    assert session.get.call_args_list == [
        call(AccountAgeAttestation, user.id, populate_existing=True),
        call(PolicyAcceptance, user.id, populate_existing=True),
    ]


@pytest.mark.parametrize(('band', 'legacy_version', 'enabled'), [
    (None, None, False),
    (None, 'unknown', False),
    (None, '2026-08-31', True),
    ('13-15', '2026-08-31', False),
    ('16-17', None, False),
    ('18+', None, True),
])
def test_ads_require_an_adult_receipt(monkeypatch, band, legacy_version, enabled):
    user, session = SimpleNamespace(id=20), Mock()
    monkeypatch.setattr(settings, "environment", "production")
    monkeypatch.setattr(settings, "admob_ios_serving", True)
    session.get.side_effect = [
        SimpleNamespace(age_band=band) if band else None,
        SimpleNamespace(version=legacy_version) if legacy_version else None,
    ]
    assert mobile_ads("ios", user, session) == {"enabled": enabled}
    assert session.get.call_count == (1 if band else 2)
