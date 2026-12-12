'use client';
import { useEffect, useState, type FormEvent } from 'react';
import { ArrowUpRight, ArrowLeft, Eye, EyeOff } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { api } from '@/lib/api';
import { checkBirthday, parseRegistrationRequirements, shouldConfirmPortalAge, type RegistrationRequirements } from '@/lib/registration-age';
import { BrandLogo } from '@/components/brand-logo';
import { PortalStudio } from '@/components/creator/portal-studio';
import Link from 'next/link';

type Member = {
  id: number;
  name: string;
  email: string;
  joined: string;
  membership: string;
  age_band?: '13-15' | '16-17' | '18+' | 'unknown';
  teen_restricted?: boolean;
};
export default function Portal() {
  const [member, setMember] = useState<Member | null>(null);
  const [loading, setLoading] = useState(true);
  const [mode, setMode] = useState<'login'|'register'>('login');
  const [showPassword, setShowPassword] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [message, setMessage] = useState('');
  const [email, setEmail] = useState('');
  const [needsVerification, setNeedsVerification] = useState(false);
  const [framed, setFramed] = useState<boolean | null>(null);
  const [requestedMode, setRequestedMode] = useState<string | null>(null);
  const [requirements, setRequirements] = useState<RegistrationRequirements | null>(null);
  const [requirementsUnavailable, setRequirementsUnavailable] = useState(false);
  const [requirementsAttempt, setRequirementsAttempt] = useState(0);
  const [birthday, setBirthday] = useState<string | null>(null);
  const confirmingAge = shouldConfirmPortalAge(requestedMode, member);
  const registering = !member && mode === 'register';
  const needsAgeCheck = registering || confirmingAge;
  useEffect(() => {
    const query = new URLSearchParams(window.location.search);
    const requestedMode = query.get('mode');
    setFramed(query.get('layout') === 'frame');
    setRequestedMode(requestedMode);
    if (requestedMode === 'register') setMode('register');
  }, []);
  useEffect(() => {
    if (!member || confirmingAge || framed !== false) return;
    const next = new URLSearchParams(window.location.search).get('next');
    const view = member.teen_restricted !== false ? ''
      : next === 'services' ? '?view=store&tab=services'
      : next === 'admin' || next === 'publishing' ? `?view=${next}` : '';
    window.location.replace(`/studio/index.html${view}`);
  }, [member, confirmingAge, framed]);
  useEffect(() => {
    if (loading || !needsAgeCheck) return;
    let active = true;
    setRequirements(null);
    setRequirementsUnavailable(false);
    api('/auth/registration-requirements').then(parseRegistrationRequirements).then((value) => {
      if (active) setRequirements(value);
    }).catch(() => {
      if (active) setRequirementsUnavailable(true);
    });
    return () => { active = false; };
  }, [loading, needsAgeCheck, requirementsAttempt]);
  async function refresh() {
    try { setMember(await api<Member>('/me')); }
    catch (e) { if ((e as {status?:number}).status !== 401) setError((e as Error).message); }
    finally { setLoading(false); }
  }
  useEffect(() => { void refresh(); }, []);
  function submitBirthday(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!requirements) return;
    const value = new FormData(event.currentTarget).get('birthday');
    const result = checkBirthday(value, requirements.minimum_age);
    if (result === 'eligible' && typeof value === 'string') {
      setError('');
      setBirthday(value);
    } else {
      setError(result === 'invalid' ? 'Enter a valid date of birth.' : 'You are not eligible for this Ziipa account.');
    }
  }
  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const fields = new FormData(event.currentTarget);
    if (needsAgeCheck && (!requirements || !birthday || fields.get('policies') !== 'on')) {
      setError('Complete the age check and accept the Ziipa policies to continue.');
      return;
    }
    setBusy(true);
    setError('');
    setMessage('');
    const credentials = { email: fields.get('email'), password: fields.get('password') };
    const eligibility = requirements && birthday && needsAgeCheck ? {
      eligibility_contract: requirements.contract,
      date_of_birth: birthday,
      accepted_policies: true,
      policy_version: requirements.policy_version,
    } : null;
    setShowPassword(false);
    try {
      if (confirmingAge) {
        await api('/auth/confirm-age', eligibility, member?.id);
        setBirthday(null);
        await refresh();
        return;
      }
      const data = registering ? { ...credentials, name: fields.get('name'), ...eligibility } : credentials;
      const result = await api<{verification_required?: boolean; message?: string}>(`/auth/${mode}`, data);
      setBirthday(null);
      if (result.verification_required) {
        if (typeof credentials.email === 'string') setEmail(credentials.email);
        setMessage(result.message || 'Check your email to verify your account, then sign in.');
        setNeedsVerification(true);
        setMode('login');
        return;
      }
      await refresh();
    } catch (e) {
      const failure = e as Error & { status?: number };
      setError(failure.message);
      if (failure.status === 403 && /verify your email/i.test(failure.message)) setNeedsVerification(true);
    } finally {
      setBusy(false);
    }
  }
  async function resendVerification(form: HTMLFormElement | null) {
    const field = form?.elements.namedItem('email');
    if (!(field instanceof HTMLInputElement) || !field.reportValidity()) return;
    setBusy(true);
    setError('');
    setMessage('');
    try {
      const result = await api<{message?: string}>('/auth/resend-verification', { email: field.value });
      setMessage(result.message || 'If the account needs verification, a new link has been sent.');
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  }
  async function logout() {
    setBusy(true); setError('');
    try { await api('/auth/logout', {}, member?.id); setBirthday(null); setMember(null); }
    catch(e) { setError((e as Error).message); }
    finally { setBusy(false); }
  }
  if (loading) return <main className="auth-page"><p role="status">Opening Ziipa…</p></main>;
  if (!member || confirmingAge) return (
    <main className="auth-page">
      <Link className="back-link" href="/"><ArrowLeft size={16}/> Back to Ziipa</Link>
      <div className="auth-shell">
        <div className="auth-story">
          <BrandLogo/>
          <h1>A space<br/>for <em>you.</em></h1>
          <p>Discover media and share your own creations.</p>
        </div>
        <section className="auth-card">
          <h2>{confirmingAge ? 'Confirm your age' : registering ? 'Create a Ziipa account' : 'Sign in'}</h2>
          {needsAgeCheck && !birthday ? (
            requirements ? <form className="ziipa-form" onSubmit={submitBirthday}>
              <label htmlFor="birthday">Date of birth</label>
              <Input id="birthday" name="birthday" type="date" required />
              <small>Ziipa uses your age to set up the right account protections.</small>
              <Button className="form-button" type="submit">Continue<ArrowUpRight size={18}/></Button>
              {error && <p className="form-error" role="alert">{error}</p>}
            </form> : requirementsUnavailable ? <div className="ziipa-form">
              <p role="alert">The age check couldn’t load.</p>
              <Button type="button" onClick={() => setRequirementsAttempt(value => value + 1)}>Try again</Button>
            </div> : <p role="status">Loading the age check…</p>
          ) : <form key={confirmingAge ? 'confirm-age' : mode} className="ziipa-form" onSubmit={submit}>
            {registering && <>
              <label htmlFor="name">Your name</label>
              <Input id="name" name="name" autoComplete="name" required maxLength={100}/>
            </>}
            {!confirmingAge && <>
              <label htmlFor="email">Email address</label>
              <Input id="email" type="email" name="email" autoComplete="email" value={email}
                onChange={(event) => setEmail(event.currentTarget.value)} required/>
              <label htmlFor="password">Password</label>
              <div className="portal-password-field">
                <Input id="password" name="password" type={showPassword ? 'text' : 'password'}
                  autoComplete={registering ? 'new-password' : 'current-password'} autoCapitalize="none"
                  spellCheck={false} minLength={registering ? 12 : 1} maxLength={128} required/>
                <button type="button" className="portal-password-toggle" aria-label={showPassword ? 'Hide password' : 'Show password'}
                  aria-controls="password" onMouseDown={(event) => event.preventDefault()}
                  onClick={() => setShowPassword((visible) => !visible)}>
                  {showPassword ? <EyeOff size={20} aria-hidden="true"/> : <Eye size={20} aria-hidden="true"/>}
                </button>
              </div>
              {registering && <small>Use at least 12 characters and a unique password.</small>}
            </>}
            {needsAgeCheck && <div className="portal-age-consent">
              <input id="accept-policies" name="policies" type="checkbox" required />
              <label htmlFor="accept-policies">I agree to the Ziipa policies linked below.</label>
            </div>}
            <Button className="form-button" type="submit" disabled={busy || (needsAgeCheck && !requirements)}>
              {busy ? 'Please wait…' : confirmingAge ? 'Confirm age' : registering ? 'Create account' : 'Sign in'}<ArrowUpRight size={18}/>
            </Button>
            {!needsAgeCheck && <Link href="/forgot-password" className="portal-recovery-link">Forgot password?</Link>}
            {!needsAgeCheck && needsVerification && (
              <Button variant="link" type="button" disabled={busy} onClick={(event) => void resendVerification(event.currentTarget.form)}>
                Resend verification email
              </Button>
            )}
            {message && <p role="status">{message}</p>}
            {error && <p className="form-error" role="alert">{error}</p>}
          </form>}
          {confirmingAge ? <div className="auth-switch">
            <Link href={framed ? '/portal?layout=frame' : '/studio/index.html'} replace>Continue to private Studio</Link>{' '}
            <Button variant="link" disabled={busy} onClick={() => void logout()}>Sign out</Button>{' '}
            <Link href="/account-deletion">Account deletion</Link>
          </div> : <div className="auth-switch">
            {mode === 'login' ? 'New to Ziipa?' : 'Already have an account?'}{' '}
            <Button variant="link" disabled={busy} onClick={() => {
              setMode(mode === 'login' ? 'register' : 'login');
              setBirthday(null);
              setShowPassword(false);
              setError('');
              setMessage('');
            }}>
              {mode === 'login' ? 'Create an account' : 'Sign in'}
            </Button>
          </div>}
          <nav className="portal-policy-links" aria-label="Ziipa policies">
            <Link href="/privacy">Privacy</Link>
            <Link href="/terms">Terms of use</Link>
            <Link href="/community">Community rules</Link>
          </nav>
        </section>
      </div>
    </main>
  );
  if (framed !== true) return <main className="auth-page"><p role="status">Opening Studio…</p><a href="/studio/index.html">Open Studio</a></main>;
  return <><PortalStudio member={member} onLogout={logout} logoutBusy={busy} onSessionEnded={()=>setMember(null)}/>{error && <p role="alert" className="cw-error">{error}</p>}</>;
}
