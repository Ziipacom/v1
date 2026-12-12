import type { Metadata } from 'next';
import { PolicyPage } from '@/components/policy-page';

export const metadata: Metadata = {
  title: 'Ziipa Community Rules',
  description: 'Ziipa’s rules for sharing media, reporting content, and blocking accounts.',
};

export default function CommunityPage() {
  return (
    <PolicyPage title="Ziipa Community Rules">
      <p>
        Ziipa is operated by Niche Labs LLC. You must be 13 or older to use Ziipa.
      </p>
      <section id="live">
        <h2>Live broadcasts</h2>
        <p>
          Keep every broadcast suitable for viewers aged 13 and up. Nudity,
          sexually explicit material and graphic violence are prohibited,
          including in guest appearances, titles, thumbnails, audio and replays.
          Get permission before showing other people. Stop the stream if a guest
          breaks these rules or someone’s safety is at risk.
        </p>
      </section>
      <section>
        <h2>Respect other people</h2>
        <p>
          Harassment, threats, hate speech, impersonation, and sharing someone
          else’s private information without their permission are prohibited.
          Scams and spam are also prohibited.
        </p>
      </section>
      <section>
        <h2>Share safely and with permission</h2>
        <p>
          Share only material you created or have permission to use. Ziipa
          prohibits public nudity, sexually explicit content, exploitation,
          non-consensual intimate imagery, and content that encourages physical
          harm or illegal activity. Graphic depictions of real-world violence are
          prohibited unless needed to report or explain a newsworthy event.
        </p>
      </section>
      <section id="child-safety">
        <h2>Child safety</h2>
        <p>
          Ziipa prohibits child sexual abuse and exploitation (CSAE), including
          grooming, sexual solicitation of minors, and child sexual abuse
          material (CSAM).
        </p>
      </section>
      <section>
        <h2>Report or block</h2>
        <p>
          Use Report on a broadcast, post, comment, or message to flag it for review.
          In an Inbox conversation, use Block this person to block their messages.
          To send a concern directly to Ziipa, open Inbox and select Feedback.
        </p>
        <p>
          Ziipa may restrict access to content or accounts that violate these
          rules. To report a safety concern or appeal a moderation decision,
          email{' '}
          <a href="mailto:ziipaziipa@gmail.com">ziipaziipa@gmail.com</a>.
        </p>
      </section>
    </PolicyPage>
  );
}
