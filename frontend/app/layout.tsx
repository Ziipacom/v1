import type { Metadata } from 'next';
import './globals.css';
import { PlatformNotice } from '@/components/platform-notice';
export const metadata: Metadata = {
  title: 'Ziipa – Video Editor, Content Planner & Personal Media OS',
  description:
    'Edit clips, add music and plan posts with Ask Ziipa. Your personal Media OS connects a creator calendar, automated reminders and publishing tools.',
  icons: { icon: { url: '/brand/ziipa-favicon.png', type: 'image/png', sizes: '1080x1080' } },
  metadataBase: new URL('https://ziipa.com'),
  openGraph: {
    title: 'Ziipa – Video Editor, Content Planner & Personal Media OS',
    description:
      'Edit clips, add music and plan posts with Ask Ziipa. Your personal Media OS connects a creator calendar, automated reminders and publishing tools.',
    type: 'website',
    siteName: 'Ziipa',
    images: [
      {
        url: '/brand/ziipa-media-os.jpg',
        width: 1200,
        height: 630,
        alt: 'Ziipa – Your personal Media OS',
      },
    ],
  },
  twitter: {
    card: 'summary_large_image',
    title: 'Ziipa – Video Editor, Content Planner & Personal Media OS',
    description:
      'Edit clips, add music and plan posts with Ask Ziipa. Your personal Media OS connects a creator calendar, automated reminders and publishing tools.',
    images: ['/brand/ziipa-media-os.jpg'],
  },
};
export default function RootLayout({
  children,
}: {
  children: React.ReactNode;
}) {
  return (
    <html lang="en">
      <body><PlatformNotice />{children}</body>
    </html>
  );
}
