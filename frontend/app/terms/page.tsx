import type { Metadata } from 'next';
import Link from 'next/link';
import { PolicyPage } from '@/components/policy-page';

export const metadata: Metadata = {
  title: 'Ziipa Terms of Use',
  description: 'Terms for using your Ziipa account and sharing media.',
};

export default function TermsPage() {
  return (
    <PolicyPage title="Ziipa Terms of Use">
      <p>Ziipa is operated by Niche Labs LLC.</p>
      <section>
        <h2>Your account</h2>
        <p>
          You must be at least 13 to use Ziipa and meet any higher minimum age
          or guardian requirements that apply where you live. Ziipa uses age
          checks to set up the right features and protections for your account.
        </p>
        <p>
          Use accurate account information, keep your sign-in details private,
          and follow the <Link href="/community">Community Rules</Link>. You are
          responsible for activity on your account. Contact support if you think
          someone else has accessed it.
        </p>
      </section>
      <section>
        <h2>Your media</h2>
        <p>
          You keep ownership of the media you create. Upload only work you own
          or have permission to share. By uploading, you allow Ziipa to store
          and process your media to provide the service. By publishing, you also
          allow Ziipa to show it according to the visibility you choose.
        </p>
      </section>
      <section>
        <h2>Live broadcasts</h2>
        <p>
          By accepting these terms, you agree to follow the{' '}
          <Link href="/community#live">Live rules</Link>. Keep broadcasts and
          replays suitable for viewers aged 13 and up. Nudity, sexually explicit
          content and graphic violence are prohibited. Ziipa may remove
          broadcasts or restrict accounts that violate these rules.
        </p>
      </section>
      <section>
        <h2>Connected services</h2>
        <p>
          Third-party services have their own terms and may have account or
          regional requirements. Review the destination before sharing media or
          broadcasting. You can disconnect services in Ziipa.
        </p>
      </section>
      <section>
        <h2>Subscriptions and storage</h2>
        <p>
          Only offers available at checkout can be purchased. Review the price,
          billing period, and renewal terms before confirming. Recurring
          subscriptions renew according to the terms shown by Apple, Google
          Play, or the web checkout provider. Manage or cancel through the
          provider that billed you. The subscription remains active with its
          provider after app or account deletion until you cancel it.
        </p>
        <p>
          Verified purchases apply to the signed-in Ziipa account and can be
          synced in Services across supported devices. A storage plan states
          your total account allowance. The highest applicable verified
          allowance applies to your account. Per-file and
          service-wide capacity limits still apply.
        </p>
        <p>
          If a subscription expires or its access cannot be verified, your
          allowance may return to the free limit. This change does not
          automatically delete existing media. New uploads and exports that
          exceed the current allowance are blocked until space or verified
          access is available. Other optional features remain subject to their
          own availability and permissions.
        </p>
      </section>
      <section>
        <h2>Manage or close your account</h2>
        <p>
          Manage your settings in Ziipa or use the{' '}
          <Link href="/account-deletion">account deletion page</Link>. For
          account, content, or moderation questions, email{' '}
          <a href="mailto:ziipaziipa@gmail.com">ziipaziipa@gmail.com</a>.
        </p>
      </section>
    </PolicyPage>
  );
}
