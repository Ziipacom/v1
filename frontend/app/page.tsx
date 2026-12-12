import type { Metadata } from 'next';
import LandingPage from '@/components/landing/landing-page';

export const metadata: Metadata = {
  alternates: { canonical: 'https://ziipa.com/' },
};

const site = {
  '@context': 'https://schema.org',
  '@type': 'WebSite',
  name: 'Ziipa',
  alternateName: 'Ziipa Media OS',
  url: 'https://ziipa.com/',
};

export default function Home() {
  return (
    <>
      <script type="application/ld+json" dangerouslySetInnerHTML={{ __html: JSON.stringify(site) }} />
      <LandingPage />
    </>
  );
}
