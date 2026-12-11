# Store implementation and commercial activation

The Store implementation shares `mobile/src/screens/store.tsx` across web, iOS and Android. It has Marketplace, Sell and Services tabs. This work is a reviewable implementation, not an activated payment service. Prices remain proposals. No merchant account, paid hosting plan, payment agreement or live subscription product was created.

## Implemented

- Account-owned mini storefronts with a name, description and explicit public switch.
- Digital media and physical merchandise listings, private drafts, publish, mark sold and archive.
- Uploaded JPG/PNG/WebP product photos, editable display captions and price/title overlays. This composes a product display from the real photo; it does not generate a fictional photo or claim a vision model inspected the product.
- Opt-in text-only Create for Me fills editable title, description, storefront name and display caption, then opens Review. Price, condition, delivery, ownership and licensing facts remain seller-controlled. The existing bounded signed Cloudflare/private text gateway is reused, with its shared free request caps. Unavailable AI leaves the draft unchanged and the manual flow available.
- Network-wide browsing of published listings from active, discoverable sellers. Search, category, type, price range, sort, pagination and creator-store filtering are server-side.
- Product photo access follows publication, storefront enablement and seller privacy. Draft photos remain owner-only. Storage URLs and paid media files are never exposed by a listing.
- Stored revisions prevent silent cross-device overwrites. A stable creation request ID prevents duplicate listings after a lost acknowledgement.
- Listing reports, scoped moderator hide/restore endpoints and audit receipts. Restoring a listing returns it to draft for seller review. Store data participates in account export/deletion.
- Services catalog and cost-driver inventory in `backend/commerce-catalog.json`. Account storage usage is shown alongside proposed packages.
- Store → Services loads platform prices for available monthly storage upgrades. iOS uses StoreKit, Android uses Google Play Billing, and signed-in web users use RevenueCat Web Billing. A shared Ziipa account receives each verified storage grant across platforms. Checkout, confirmation, and restore have separate states.
- Server-only RevenueCat verification, random account-bound purchase identities, configured product allowlist, sandbox/refund/expiry checks and webhook authentication. Webhooks re-fetch provider truth instead of trusting embedded entitlement claims. Stale snapshots fail closed; owner storage upgrades still respect the global project cap. Existing media is not deleted on expiry.
- Limited iPhone beta purchase protection remains in both transport and native purchase code.

## Draft packages for owner review

All proposed prices are USD/month; platform-localized prices and final terms must come from the relevant store. Storage is measured in GiB, not decimal GB. The highest account storage allowance applies; these first packages do not stack.

| Package | Draft price | Storage | Scope |
| --- | ---: | ---: | --- |
| Free | $0 | Existing 1 GiB account cap | Current available tools and free provider limits |
| Creator | $7.99 | 10 GiB | Proposed larger listing and AI allowances, subject to measurements and implementation |
| Studio | $19.99 | 50 GiB | Proposed expanded creation and automation allowances, subject to provider readiness |
| Storage 10 | $1.99 | 10 GiB | Storage-only proposal |
| Storage 50 | $4.99 | 50 GiB | Storage-only proposal |

The inventory covers storage, AI listing copy, music, captions, narration, own-voice cloning, video exports, agent/workflow execution, imports/publishing, live/recording minutes, product artwork, commerce operations, IPFS/minting, notifications and messaging. Unavailable capabilities must not be advertised as unlocked by payment. Only storage has an implemented paid admission hook in this change; other expanded paid quotas remain to implement and measure before those benefits can be sold.

## Cost constraints checked 2026-10-28

- [Cloudflare R2 pricing](https://developers.cloudflare.com/r2/pricing/): Standard storage is $0.015/GB-month beyond the shared free allocation; requests are separately metered. Ten GiB is about $0.16/month of raw storage, and fifty GiB about $0.81, before request rounding, copies, processing, database, support, tax and payment fees. These are illustrative storage-only calculations, not total product costs or authorization to incur them.
- [Workers AI pricing](https://developers.cloudflare.com/workers-ai/platform/pricing/): Workers Free includes a shared daily allocation. Higher throughput requires a paid plan or supported credits. A subscription does not automatically increase the project allowance. This implementation retains the current free gateway and does not add a paid fallback.
- [RevenueCat pricing](https://www.revenuecat.com/pricing/) has a tracked revenue threshold. The integration is disabled pending approval of pricing and provider terms.
- [Apple purchase rules](https://developer.apple.com/app-store/review/guidelines/#in-app-purchase) and [Google Play Payments](https://support.google.com/googleplay/android-developer/answer/9858738) distinguish digital features/content from physical merchandise. The implementation uses platform billing for digital service upgrades; it does not send native users to an unapproved web payment shortcut.
- [Apple Small Business Program](https://developer.apple.com/app-store/small-business-program/) eligibility and [Google service fees](https://support.google.com/googleplay/android-developer/answer/112622) require separate review. No fee eligibility is assumed for Niche Labs LLC.

The current production project media cap is 6 GiB shared. Checkout offers appear only for implemented storage tiers that fit under the configured project cap and increase the baseline account allowance. Set project capacity for the total expected usage across paying accounts before enabling a tier. Billing and storage upgrade activation default to off.

## No-charge storage checkout for testers

The sandbox plan raises one test account’s storage allowance from 1 GiB to 2 GiB. The shared cap stays at 6 GiB. Use a separate RevenueCat project and a Ziipa API with its own database, Redis, and media storage. Start with one disposable Ziipa account. [RevenueCat Test Store](https://www.revenuecat.com/docs/test-and-launch/sandbox/test-store)

1. In RevenueCat’s Ziipa Sandbox project, use the monthly `ziipa_storage_2_sandbox_monthly` Test Store product linked to `ziipa_storage_2_sandbox` in the default offering. Test Store simulates the transaction at no cost. It requires no Stripe gateway or app-store billing account.
2. In the isolated API, set `ENVIRONMENT=staging` and `MEDIA_PROJECT_MAX_BYTES=6442450944`. Set `BILLING_ENABLED`, `BILLING_STORAGE_UPGRADES_ENABLED`, `BILLING_ALLOW_SANDBOX`, and `BILLING_TEST_STORE_ENABLED` to `true`. Set `BILLING_TEST_STORE_PRODUCT_ID` to the exact RevenueCat product ID and `BILLING_TEST_STORE_USER_IDS` to a JSON array containing the local tester’s account ID. The Test Store public key goes in `BILLING_TEST_STORE_PUBLIC_KEY`. Set the project’s server-only REST API v1 key and a random webhook authorization value in `BILLING_REVENUECAT_SECRET` and `BILLING_WEBHOOK_AUTHORIZATION`. Keep live public keys and product maps empty in this environment. The app can verify directly while testing a local API. For a hosted sandbox callback, configure the sandbox project to send events to that environment’s `/api/services/webhooks/revenuecat` endpoint with the same authorization value.
3. Run iOS and Android in Expo development clients compiled in Debug. Run the web client as a standalone preview. Point all three to the same isolated API with `EXPO_PUBLIC_API_URL`. Set `APP_VARIANT=preview`, `EXPO_PUBLIC_BILLING_TEST_STORE=true`, `EXPO_PUBLIC_PORTAL_MODE=false`, and demo/concept flags to `false`. Use a separate bundle ID for the device builds, such as `ZIIPA_APP_ID=com.ziipa.app.billingqa`. TestFlight and Google Play test-track builds need their own platform sandboxes and signed store builds.
4. Sign in to the same Ziipa sandbox account on all three clients and open Store → Services. Complete one purchase and verify that Ziipa shows 2 GiB after checking its status. Refresh Services on the other two clients and confirm the same allowance. Repeat with a fresh test account if starting the purchase on a different client. Verify another account retains 1 GiB, cancellation grants nothing, and expired or refunded purchases return to 1 GiB. Check promptly because a monthly Test Store purchase expires on an accelerated schedule.

## Compact creator workflow (1.0.15)

Marketplace uses two square-photo columns on phones and three on desktop, with
price and title below each photo. The Discover side-menu Store action opens
Marketplace directly. Sell has Create, Review and Publish steps; storefront
settings and saved products open in separate panels. Native camera capture and
file uploads use explicit user actions. Publishing never follows AI generation
automatically, and storefront visibility is confirmed by the server before the
Publish action becomes available. Checkout and payouts remain disabled.

Promote has Campaigns, Calendar, Networks and Published icon shortcuts above
Plan, Networks and Activity tabs. Only one section expands at a time, and
expanded sections avoid nested decorative cards. Processing/provider readiness
continues to reflect actual server receipts.

## Before accepting payments

1. Review final package prices and deliverable benefits; set measured per-feature allowances and spending limits. Do not sell Creator/Studio promises whose expanded services are not implemented.
2. Review the merchant of record, seller fees, payout provider, taxes, disputes, refunds, digital license/delivery and merchandise shipping/returns. Digital creator sales require their own compliant product/payment design; the Services subscription adapter does not implement arbitrary creator-item checkout.
3. Review commercial privacy/marketplace terms and SDK privacy declarations. The existing limited beta notice has not been changed to authorize new commercial processing.
4. Configure approved Apple/Google subscription products, merchant agreements, tax/banking details and sandbox testers. Create or connect RevenueCat only after its terms, fee threshold and data processing are approved. Use the restore policy that retains purchases with the original Ziipa account; do not silently transfer subscriptions between unrelated accounts.
5. Configure web billing with an approved provider and verified webhook. No card details should pass through Ziipa's API.
6. Configure the Apple, Google Play and web apps under the same RevenueCat project. Put the reviewed monthly products in the current offering on each platform. Set the matching public SDK keys, the server-only `BILLING_REVENUECAT_SECRET`, and a webhook authorization value of at least 32 characters. Map each distinct provider product ID to `storage_2`, `storage_10` or `storage_50` in `BILLING_PRODUCT_PLANS` and to `ios`, `android`, or `web` in `BILLING_PRODUCT_PLATFORMS`. Use `product_id:base_plan_id` for Google Play subscriptions with base plans. Point RevenueCat to `/api/services/webhooks/revenuecat` on the API origin. Keep `BILLING_ALLOW_SANDBOX=false` in production and use isolated staging for sandbox grants.
7. Run purchases, cancellation/expiry/refund, restore, offline retry, identity switch, provider outage and cross-device entitlement tests with real sandbox providers. Current automated verification uses deterministic provider fixtures; it is not live payment acceptance.
8. Build and test new native binaries containing the purchase SDK. JS exports and type checks do not prove native signing/compilation or device purchase acceptance. Keep the existing iPhone limited beta purchase lock until a reviewed commercial build is intended.
9. Apply additive migration `20261028_0014`, deploy the shared source, and ship matching native builds as one reviewed release. Nothing in this document authorizes a new deploy key or changes the existing release.

## First storage subscription review

Prepare and test the exact 2 GiB launch product in the signed native review build.
Apple and Google can supply sandbox receipts for the configured production SKU
during review. Leave all general sandbox flags off. Set
`BILLING_STORE_REVIEW_ENABLED=true` with the dedicated Ziipa reviewer account IDs
in `BILLING_STORE_REVIEW_USER_IDS`. Put the verified native product IDs in
`BILLING_STORE_REVIEW_PRODUCTS`, keyed by `ios` and `android`. Use the same exact
keys in the existing product plan and platform maps, including the base-plan
suffix on Google Play. A single native platform may be configured first. Leave
`BILLING_PUBLIC_CHECKOUT_ENABLED=false` throughout review. This switch
independently keeps ordinary checkout closed while provider verification and restore run.

During the review window, only those accounts can start the mapped native
checkout. Existing customers can still restore their purchases. Document the
reviewer account and sandbox purchase path in the store review fields. Verify
the native checkout with Apple’s review sandbox and a Google Play license
tester before submission.

Before opening public checkout, verify that capacity for each subscriber can
be reserved within the shared project storage limit. Disable reviewer-only
checkout and explicitly enable public checkout when the release is authorized.

## Promote presentation

Promote now has one four-icon shortcut row: Campaigns, Calendar, Networks and Published. The release plan, media selector, private brief, publishing readiness, email/ads setup and campaign progress are individual +/− accordion panels. Only one main panel is expanded. Individual network and ad setup details also expand on demand. Brief/source/checklist state remains in the parent while a panel is collapsed; all existing authorization, save and navigation handlers remain intact.

## Compact Store presentation

Marketplace, Sell and Services use plain text tabs with a selected underline. Services shows storage usage, available subscriptions, and the current account's restore or management controls. Signed-out web users opening `/studio/?view=store&tab=services` return to Services after signing in. Product and storefront fields survive switching tabs.
