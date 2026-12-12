from contextlib import asynccontextmanager
from datetime import datetime, timezone
import hashlib
import ipaddress
import logging
from pathlib import Path
import secrets
import time
import uuid
from typing import Literal

from fastapi import FastAPI, Depends, HTTPException, Request, Response
from fastapi.exception_handlers import request_validation_exception_handler
from fastapi.exceptions import RequestValidationError
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import JSONResponse
from pydantic import BaseModel, ConfigDict, EmailStr, Field, model_validator
from pydantic_settings import BaseSettings, SettingsConfigDict
from pwdlib import PasswordHash
from redis import Redis
from redis.exceptions import RedisError
from sqlalchemy import CheckConstraint, ForeignKey, create_engine, String, DateTime, select, text
from sqlalchemy.exc import IntegrityError
from sqlalchemy.orm import DeclarativeBase, Mapped, mapped_column, sessionmaker, Session

from age_policy import AgeBand, EligibilityInput, add_attestation, confirm_age, private_age_fields, registration_requirements, signup_band


class Settings(BaseSettings):
    database_url: str = 'postgresql+psycopg://ziipa:ziipa_local@127.0.0.1:55439/ziipa'
    redis_url: str = 'redis://127.0.0.1:56389/0'
    frontend_origin: str = 'http://localhost:5178'
    mobile_web_origin: str = 'http://localhost:8082'
    uploads_dir: str = str(Path(__file__).resolve().parent / 'uploads')
    secure_cookies: bool = False
    ziipa_proxy_secret: str = Field(default='', repr=False)
    moderator_emails: str = ''
    enable_demo_catalog: bool = True
    admob_android_serving: bool = False
    admob_ios_serving: bool = False
    social_bluesky_client_id: str = ''
    social_facebook_client_id: str = ''
    social_instagram_client_id: str = ''
    social_tiktok_client_id: str = ''
    social_twitch_client_id: str = ''
    social_youtube_client_id: str = ''
    social_public_sync_enabled: bool = True
    social_facebook_imports_enabled: bool = False
    social_facebook_imports_approved: bool = False
    social_facebook_login_config_id: str = Field(default='', max_length=50, pattern=r'^(?:[1-9][0-9]{0,49})?$')
    social_instagram_imports_enabled: bool = False
    social_instagram_imports_approved: bool = False
    social_instagram_login_config_id: str = Field(default='', max_length=50, pattern=r'^(?:[1-9][0-9]{0,49})?$')
    social_tiktok_imports_enabled: bool = False
    social_tiktok_imports_approved: bool = False
    social_youtube_imports_enabled: bool = False
    social_youtube_api_key: str = Field(default='', repr=False)
    social_youtube_daily_budget: int = Field(default=3000, ge=3, le=4500)
    social_invite_url: str = 'https://ziipa.com'
    environment: str = 'development'
    release: str = 'local'
    api_public_origin: str = 'http://localhost:8018'
    public_app_url: str = 'http://localhost:5178'
    require_email_verification: bool = False
    age_gate_enabled: bool = False
    teen_registration_enabled: bool = False
    resend_api_key: str = ''
    email_from: str = 'Ziipa <accounts@ziipa.com>'
    sentry_dsn: str = ''
    media_storage_backend: Literal['local', 'r2'] = 'local'
    r2_endpoint_url: str = ''
    r2_access_key_id: str = ''
    r2_secret_access_key: str = ''
    r2_bucket_name: str = ''
    r2_presign_ttl_seconds: int = 900
    r2_download_ttl_seconds: int = 300
    model_config = SettingsConfigDict(env_file='.env', extra='ignore', hide_input_in_errors=True)

    @model_validator(mode='after')
    def validate_age_gate(self):
        if self.teen_registration_enabled and not self.age_gate_enabled:
            raise ValueError('Teen registration requires the age gate.')
        return self


settings = Settings()

if settings.sentry_dsn:
    import sentry_sdk
    sentry_sdk.init(dsn=settings.sentry_dsn, environment=settings.environment,
                    release=settings.release, traces_sample_rate=0.1,
                    send_default_pii=False, max_request_body_size='never', include_local_variables=False)

logging.basicConfig(level=logging.INFO, format='%(message)s')
logger = logging.getLogger('ziipa.api')

class QueryRedactionFilter(logging.Filter):
    def filter(self, record):
        # Uvicorn includes the raw query in its third access-log argument.
        # OAuth codes, signed media URLs and one-time tickets must stay out of logs.
        if isinstance(record.args, tuple) and len(record.args) == 5:
            args = list(record.args)
            args[2] = str(args[2]).split('?', 1)[0]
            record.args = tuple(args)
        return True

logging.getLogger('uvicorn.access').addFilter(QueryRedactionFilter())
logging.getLogger('httpx').setLevel(logging.WARNING)
logging.getLogger('httpcore').setLevel(logging.WARNING)


def configured_origins():
    return tuple(
        origin.strip().rstrip('/')
        for value in (settings.frontend_origin, settings.mobile_web_origin)
        for origin in value.split(',')
        if origin.strip()
    )


TRUSTED_ORIGINS = configured_origins()


def sqlalchemy_database_url(value: str):
    # Render provides a standard postgresql:// URL. Select the installed
    # psycopg v3 driver explicitly instead of falling back to psycopg2.
    if value.startswith('postgresql://'):
        return 'postgresql+psycopg://' + value.removeprefix('postgresql://')
    return value


engine = create_engine(sqlalchemy_database_url(settings.database_url), pool_pre_ping=True)
SessionLocal = sessionmaker(engine)
cache = Redis.from_url(settings.redis_url, decode_responses=True, socket_connect_timeout=2, socket_timeout=2)
passwords = PasswordHash.recommended()
DUMMY_HASH = passwords.hash(secrets.token_urlsafe(32))


class Base(DeclarativeBase):
    pass


class User(Base):
    __tablename__ = 'users'
    id: Mapped[int] = mapped_column(primary_key=True)
    name: Mapped[str] = mapped_column(String(100))
    email: Mapped[str] = mapped_column(String(320), unique=True)
    password_hash: Mapped[str] = mapped_column(String(255))
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=lambda: datetime.now(timezone.utc))


class AccountAgeAttestation(Base):
    __tablename__ = 'account_age_attestations'
    __table_args__ = (CheckConstraint("age_band IN ('13-15', '16-17', '18+')", name='ck_account_age_band'),)

    owner_id: Mapped[int] = mapped_column(ForeignKey('users.id', ondelete='CASCADE'), primary_key=True)
    age_band: Mapped[AgeBand] = mapped_column(String(5))
    eligibility_contract: Mapped[str] = mapped_column(String(30))
    policy_version: Mapped[str] = mapped_column(String(30))
    attested_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=lambda: datetime.now(timezone.utc))


class Waitlist(Base):
    __tablename__ = 'waitlist'
    id: Mapped[int] = mapped_column(primary_key=True)
    name: Mapped[str] = mapped_column(String(100))
    email: Mapped[str] = mapped_column(String(320), unique=True)
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=lambda: datetime.now(timezone.utc))


@asynccontextmanager
async def lifespan(app):
    # Hosted demos and production must use the versioned startup migrations.
    if settings.environment.lower() in {'development', 'test'}:
        Base.metadata.create_all(engine)
    from hosted_automation import automation
    from hosted_renderer import rendering
    try:
        async with automation(app), rendering():
            yield
    finally:
        cache.close()
        engine.dispose()


app = FastAPI(title='Ziipa API', version='0.1.0', lifespan=lifespan)
app.add_middleware(CORSMiddleware, allow_origins=list(TRUSTED_ORIGINS), allow_credentials=True,
                   allow_methods=['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
                   allow_headers=['Content-Type', 'Authorization', 'X-Request-ID', 'X-Ziipa-User'],
                   expose_headers=['X-Request-ID'])


@app.exception_handler(RequestValidationError)
async def validation_error(request: Request, exc: RequestValidationError):
    if request.method == 'POST' and request.url.path.rstrip('/') in {
        '/api/auth/register', '/api/mobile/auth/register', '/api/auth/confirm-age',
    }:
        # Pydantic's usual error body includes rejected input, which can contain a birth date.
        return JSONResponse(status_code=422, content={'detail': 'Check the form details and try again.'})
    return await request_validation_exception_handler(request, exc)


@app.middleware('http')
async def private_api_responses(request: Request, call_next):
    request_id = request.headers.get('x-request-id', '')[:80] or str(uuid.uuid4())
    started = time.monotonic()
    response = await call_next(request)
    response.headers['Cache-Control'] = 'private, no-store'
    response.headers['X-Content-Type-Options'] = 'nosniff'
    response.headers['X-Request-ID'] = request_id
    logger.info('%s', {'event': 'http_request', 'request_id': request_id,
                       'method': request.method, 'path': request.url.path,
                       'status': response.status_code,
                       'duration_ms': round((time.monotonic() - started) * 1000)})
    return response


def db():
    with SessionLocal() as session:
        yield session


def guard(request: Request):
    origin = request.headers.get('origin', '').rstrip('/')
    if origin and origin not in TRUSTED_ORIGINS:
        raise HTTPException(403, 'Untrusted origin')
    ip = request.client.host if request.client else 'unknown'
    if len(settings.ziipa_proxy_secret) >= 32 and secrets.compare_digest(
        request.headers.get('x-ziipa-proxy-secret', ''), settings.ziipa_proxy_secret
    ):
        try:
            ip = str(ipaddress.ip_address(request.headers.get('x-ziipa-client-ip', '')))
        except ValueError:
            raise HTTPException(400, 'Invalid proxy client address')
    key = 'rate:' + hashlib.sha256((ip + request.url.path).encode()).hexdigest()
    try:
        count = cache.eval("local n=redis.call('INCR',KEYS[1]); if n==1 then redis.call('EXPIRE',KEYS[1],60) end; return n", 1, key)
        if count > 15:
            raise HTTPException(429, 'Too many attempts. Please wait a minute.')
    except RedisError:
        raise HTTPException(503, 'Session service unavailable. Please try again.')


def current_user(request: Request, session: Session = Depends(db)):
    authorization = request.headers.get('authorization')
    prefix = 'session:'
    if authorization is not None:
        scheme, _, token = authorization.partition(' ')
        if scheme.lower() != 'bearer' or not token or len(token) > 256:
            raise HTTPException(401, 'Invalid mobile session')
        prefix = 'mobile_session:'
    else:
        token = request.cookies.get('ziipa_session', '')
    if not token:
        raise HTTPException(401, 'Please sign in')
    try:
        uid = cache.get(prefix + hashlib.sha256(token.encode()).hexdigest())
    except RedisError:
        raise HTTPException(503, 'Session service unavailable')
    user = session.get(User, int(uid)) if uid else None
    if not user:
        raise HTTPException(401, 'Please sign in')
    expected_user = request.headers.get('x-ziipa-user')
    if expected_user is not None and expected_user != str(user.id):
        raise HTTPException(401, 'The signed-in account changed. Reopen your portal before continuing.')
    from teen_access import enforce_teen_access
    enforce_teen_access(request, session, user)
    from admin_services import enforce_account_active, require_mutations_open
    enforce_account_active(session, user)
    path_parts = request.url.path.strip('/').split('/')
    live_cleanup = (request.method == 'POST' and path_parts[:3] == ['api', 'live', 'streams']
        and ((len(path_parts) == 5 and path_parts[4] == 'end')
             or (len(path_parts) == 6 and path_parts[4:] == ['destinations', 'twitch'])))
    gallery_disable = (request.method == 'POST' and path_parts == ['api', 'creator', 'gallery', 'disable'])
    inbox_report = (request.method == 'POST' and len(path_parts) == 5
        and path_parts[:3] == ['api', 'inbox', 'messages'] and path_parts[4] == 'report')
    social_disconnect = (request.method == 'POST' and len(path_parts) == 4 and path_parts[:2] == ['api', 'social']
        and path_parts[2] in ('bluesky', 'facebook', 'instagram', 'tiktok', 'twitch', 'youtube') and path_parts[3] == 'disconnect')
    # Privacy, sign-out, consent revocation and reporting remain available
    # during maintenance. Twitch enablement has its own fresh route-level guard;
    # detaching or stopping a stream must remain possible during maintenance.
    if (request.method not in {'GET', 'HEAD', 'OPTIONS'}
            and not live_cleanup
            and not gallery_disable
            and not inbox_report
            and not social_disconnect
            and not request.url.path.startswith(('/api/account/', '/api/auth/',
                '/api/mobile/auth/', '/api/notifications/', '/api/safety/'))):
        require_mutations_open(session, user)
    return user


def start_session(user, response, session):
    from admin_services import enforce_account_active
    enforce_account_active(session, user)
    token = secrets.token_urlsafe(32)
    from account_services import remember_session, session_key
    remember_session(user.id, session_key('session:', token), 86400)
    response.set_cookie('ziipa_session', token, httponly=True, secure=settings.secure_cookies, samesite='lax', max_age=86400, path='/')


class Join(BaseModel):
    name: str = Field(min_length=1, max_length=100, pattern=r'.*\S.*')
    email: EmailStr


class Register(Join):
    model_config = ConfigDict(extra='forbid', hide_input_in_errors=True)

    password: str = Field(min_length=12, max_length=128)


class EligibilityRegister(Register, EligibilityInput):
    pass


class Login(BaseModel):
    email: EmailStr
    password: str = Field(min_length=1, max_length=128)


@app.get('/api/livez')
async def liveness():
    # Frequent host probes must not wake Neon or consume Redis operations.
    # Dependency readiness remains a separate, explicitly requested diagnostic.
    return {'status': 'alive', 'scope': 'process'}


@app.get('/api/health')
def health(response: Response):
    services = {}
    try:
        with engine.connect() as connection:
            connection.execute(text('SELECT 1'))
        services['database'] = 'connected'
    except Exception:
        services['database'] = 'unavailable'
    try:
        cache.ping()
        services['redis'] = 'connected'
    except RedisError:
        services['redis'] = 'unavailable'
    services['media_storage'] = settings.media_storage_backend
    services['email'] = 'configured' if settings.resend_api_key else 'demo'
    services['environment'] = settings.environment
    from render_services import config as renderer_config, readiness
    services['renderer'] = {'enabled': bool(renderer_config.enabled),
                            'worker_ready': False, 'can_render': False, 'can_remix': False}
    try:
        renderer = readiness()
        # Only report this API's scoped worker heartbeat, never its scope or
        # configuration details. Rendering is optional and cannot fail health.
        services['renderer'].update(worker_ready=bool(renderer['worker_ready']),
                                    can_render=bool(renderer['can_render']),
                                    can_remix=renderer.get('can_remix') is True)
    except Exception:
        pass
    if 'unavailable' in services.values():
        response.status_code = 503
    return services


@app.post('/api/waitlist', dependencies=[Depends(guard)])
def join(data: Join, session: Session = Depends(db)):
    session.add(Waitlist(name=data.name.strip(), email=str(data.email).lower()))
    try:
        session.commit()
    except IntegrityError:
        session.rollback()
    return {'message': "You're on the list. Thanks for being part of what comes next."}


@app.get('/api/auth/registration-requirements')
def age_requirements():
    return registration_requirements()


@app.post('/api/auth/register', status_code=201, dependencies=[Depends(guard)])
def register(data: EligibilityRegister | Register, response: Response, session: Session = Depends(db)):
    from admin_services import require_registration_open
    require_registration_open(session)
    band = signup_band(data)
    user = User(name=data.name.strip(), email=str(data.email).lower(), password_hash=passwords.hash(data.password))
    session.add(user)
    try:
        if band is not None:
            session.flush()
            add_attestation(session, user, band)
        session.commit()
    except IntegrityError:
        session.rollback()
        raise HTTPException(409, 'Unable to create an account with these details. Try signing in.')
    session.refresh(user)
    from account_services import send_verification
    send_verification(session, user)
    if settings.require_email_verification:
        return {'name': user.name, 'email': user.email, 'email_verified': False,
                'verification_required': True,
                'message': 'Check your email to verify the account, then sign in.'}
    start_session(user, response, session)
    return {'name': user.name, 'email': user.email, 'email_verified': False}


@app.post('/api/auth/confirm-age', dependencies=[Depends(guard)])
async def confirm_account_age(data: EligibilityInput, user: User = Depends(current_user), session: Session = Depends(db)):
    return await confirm_age(data, session, user)


@app.post('/api/auth/login', dependencies=[Depends(guard)])
def login(data: Login, response: Response, session: Session = Depends(db)):
    user = session.scalar(select(User).where(User.email == str(data.email).lower()))
    valid = passwords.verify(data.password, user.password_hash if user else DUMMY_HASH)
    if not user or not valid:
        raise HTTPException(401, 'Email or password is incorrect')
    if settings.require_email_verification:
        from account_services import state_for
        if not state_for(session, user).email_verified_at:
            raise HTTPException(403, 'Verify your email before signing in.')
    start_session(user, response, session)
    return {'name': user.name, 'email': user.email}


@app.post('/api/auth/logout', dependencies=[Depends(guard)])
def logout(request: Request, response: Response, session: Session = Depends(db)):
    if request.headers.get('x-ziipa-user') is not None:
        current_user(request, session)
    token = request.cookies.get('ziipa_session', '')
    from account_services import forget_session, session_key
    key = session_key('session:', token)
    uid = cache.get(key) if token else None
    if uid:
        from notification_services import revoke_session_devices
        revoke_session_devices(session, int(uid), key)
        session.commit()
    forget_session(int(uid) if uid else None, key)
    response.delete_cookie('ziipa_session', path='/')
    return {'ok': True}


@app.get('/api/me')
def me(user: User = Depends(current_user), session: Session = Depends(db)):
    from account_services import state_for
    from admin_services import admin_role
    state = state_for(session, user)
    verified = bool(state.email_verified_at)
    session.commit()
    role = admin_role(session, user)
    return {'id': user.id, 'name': user.name, 'email': user.email, 'email_verified': verified,
            'joined': user.created_at.isoformat(), 'membership': 'Early explorer',
            'role': role, 'account_status': 'active', 'is_admin': role in {'owner', 'admin'},
            'is_moderator': role in {'owner', 'admin', 'moderator'}, **private_age_fields(session, user)}


from creator import router as creator_router
app.include_router(creator_router)
from mobile_api import router as mobile_router
app.include_router(mobile_router)
from web3_api import router as web3_router
app.include_router(web3_router)
from account_services import router as account_router
app.include_router(account_router)
from social_api import router as social_router
app.include_router(social_router)
from live_api import router as live_router
app.include_router(live_router)
from live_networks import router as live_network_router
app.include_router(live_network_router)
from live_recordings import router as live_recordings_router
app.include_router(live_recordings_router)
from live_webhooks import router as live_webhooks_router
app.include_router(live_webhooks_router)
from notification_api import router as notification_router
app.include_router(notification_router)
from inbox_api import router as inbox_router
from inbox_feedback import router as inbox_feedback_router
app.include_router(inbox_router)
app.include_router(inbox_feedback_router)
from social_publishing import router as publishing_router
app.include_router(publishing_router)
from social_read_imports import router as social_read_router
app.include_router(social_read_router)
from render_api import router as render_router
app.include_router(render_router)
from remix_api import router as remix_router
app.include_router(remix_router)
from personal_media import router as personal_media_router
app.include_router(personal_media_router)
from media_workflows import router as media_workflows_router
app.include_router(media_workflows_router)
from hosted_automation import router as alarm_router
app.include_router(alarm_router)
from assistant_api import router as assistant_router
app.include_router(assistant_router)
from music_api import router as music_router
app.include_router(music_router)
from narration_api import router as narration_router
app.include_router(narration_router)
from caption_api import router as caption_router
app.include_router(caption_router)
from title_api import router as title_router
app.include_router(title_router)
from agent_api import router as agent_router
app.include_router(agent_router)
from creation_campaigns import router as campaign_router
app.include_router(campaign_router)
from calendar_api import router as calendar_router
app.include_router(calendar_router)
from calendar_connections_api import router as calendar_connections_router
app.include_router(calendar_connections_router)
from media_rewards import router as rewards_router
app.include_router(rewards_router)
from rewards_redemption import router as rewards_settlement_router
app.include_router(rewards_settlement_router)
from admin_api import router as admin_router, platform_router
app.include_router(admin_router)
app.include_router(platform_router)
from public_gallery import owner_router as gallery_owner_router, public_router as public_gallery_router
from profile_api import router as profile_router
app.include_router(profile_router)
from profile_follows import router as profile_follows_router
app.include_router(profile_follows_router)
app.include_router(gallery_owner_router)
app.include_router(public_gallery_router)
from marketplace import router as store_router
app.include_router(store_router)
from marketplace_payments import router as marketplace_payment_router, webhooks as marketplace_payment_webhooks
app.include_router(marketplace_payment_router)
app.include_router(marketplace_payment_webhooks)
from marketplace_paypal import router as marketplace_paypal_router, webhooks as marketplace_paypal_webhooks
app.include_router(marketplace_paypal_router)
app.include_router(marketplace_paypal_webhooks)
from commerce_billing import router as services_router, webhooks as billing_webhooks
app.include_router(services_router)
app.include_router(billing_webhooks)
