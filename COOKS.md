# Cooks: feature write-up

> A cook is an idea with its own feed. People post into it, boost it, fork it, and the person who starts it earns from boosts inside it.
>
> **Status (2026-12-23): built and tested in a contributor's fork. Not merged here.** This file describes what that code does, so it can be reviewed, rebuilt or merged from one shared description. It covers built behaviour and known gaps only.
>
> **The money parts have not been signed off by the owner.** They were audited twice in the fork. No cook has yet been paid for end to end on a live site.

## 1. What is built

| Piece | What it does | Main commit |
|---|---|---|
| Phone shell | 48px header, slide-in side menu, one-line Bootboard | [7eaa1cc](https://github.com/Challotes/opencook/commit/7eaa1cc) |
| Post rows | Every row looks the same: name, time, text, boost button; day lines between days | [15d52e9](https://github.com/Challotes/opencook/commit/15d52e9), [e9b4595](https://github.com/Challotes/opencook/commit/e9b4595), [c81b5dd](https://github.com/Challotes/opencook/commit/c81b5dd) |
| Search | Find any post from the side menu and open the feed at it | [f44e9f2](https://github.com/Challotes/opencook/commit/f44e9f2) |
| Cook feeds | Cooks listed in the menu with unread counts; one feed per cook | [6e4679a](https://github.com/Challotes/opencook/commit/6e4679a) |
| Fork a cook | A fork goes live only when its fee is paid | [a1a8763](https://github.com/Challotes/opencook/commit/a1a8763) |
| Start a cook, builder share | Anyone can start one; its builder gets the 15% creator share inside it | [0a386a5](https://github.com/Challotes/opencook/commit/0a386a5) |
| Fee and names | A set fee, first paid claim gets the name, payment names the cook on-chain | [3c86e0b](https://github.com/Challotes/opencook/commit/3c86e0b) |
| Off-switch | Turns cook payments off without touching reading or posting | [b935cb5](https://github.com/Challotes/opencook/commit/b935cb5) |
| Instant, then final | Live once the network sees the payment, final once it is in a block | [fdde617](https://github.com/Challotes/opencook/commit/fdde617) |
| Audit fixes | Four findings from the second payment audit | [be09071](https://github.com/Challotes/opencook/commit/be09071) |

Also in the fork, and separate from cooks: a "Show more" fold on long posts ([56002d5](https://github.com/Challotes/opencook/commit/56002d5)), a motion pass ([e182f52](https://github.com/Challotes/opencook/commit/e182f52)), flat panels ([c9ee2cc](https://github.com/Challotes/opencook/commit/c9ee2cc)), and one free boost a day per wallet ([7f5b92e](https://github.com/Challotes/opencook/commit/7f5b92e), a fairness change that needs its own decision).

## 2. The rules

**Posting into a cook.** A post belongs to a cook when its text *starts* with the cook's tag: capital `OC` joined to the name.

```
OCfroge add a hat
```

- The cook's id is the name in lowercase, letters and digits only, 3 to 32 characters. `OCMy.Cook` and `OCmycook` are the same cook.
- A post is in one cook at most. A tag for a cook that does not exist does nothing.
- The tag is part of the signed post text, so which posts carry which tag can be read from the chain. The database tables are an index.

**Starting a cook.** The first line must be exactly this. The pitch goes on the lines after it.

```
OCmycook spawn
What it is, in a sentence or two.
```

**Forking a cook.**

```
OCmyfork fork of OCmycook
What is different about this one.
```

**Claims.** A spawn or fork post is only a *claim*. It reserves nothing, and any number of people can claim the same name. The first claim that is paid for gets it.

**The builder.** One account signs the claim, pays the fee and becomes the cook's builder. Nobody picks or approves builders. The first 13 cooks were filed by hand from older posts and have no builder.

**The money.**

- The fee is an ordinary paid boost at a larger price, split the usual way: 5% platform, 15% creator, 80% contributor pool. Nobody holds the money in between.
- The amount is `COOK_FEE_SATS`. Unset means 100,000,000 sats (1 BSV). **The owner has not fixed the amount.**
- Which post the fee boosts:

| Claim | Post boosted |
|---|---|
| A new cook | The claim's own post |
| A fork of a cook with a confirmed builder | The parent cook's first post, so the parent's builder gets the 15% |
| A fork of a cook with no builder | The claim's own post |

- After that, a boost on any post inside a cook with a confirmed builder pays the 15% to the builder instead of the post's author. Percentages and pool are unchanged.

## 3. How a payment takes a cook live

1. **Claim.** The browser signs and posts the spawn or fork text. `createPost` records the claim in the same database transaction as the post.
2. **Quote.** `GET /api/boot-shares?postId=&cook=&claim=` returns the split at the cook fee, signed by the server.
3. **Pay.** The browser builds and broadcasts the transaction with `clientSideBoot`. Its on-chain record carries `cook: <id>`.
4. **Save.** The browser stores the txid, raw transaction and signed quote. Every retry sends this same payment.
5. **Record.** `POST /api/boot-confirm`, as for any paid boost.
6. **Activate.** The payer signs `spawn:<cookId>:<txid>` and calls `activateFork`. The cook goes live if the checks below pass.
7. **Confirm.** A sweep, started by normal traffic, follows the payment until it is in a block.

**Checks at step 6**

- The signature is valid, and the server signed the quote.
- The network has seen the payment and nothing is competing for the same coins.
- The name is still free, and the payer signed the claim.
- The payment is a recorded, paid (not free) boost made after the claim.
- The on-chain record names this cook, this payer and the right post.
- Every share in the quote was paid in the transaction's outputs, and the total is at least the current fee.
- The payment has not already taken another cook live.

**Why the quote is signed.** Shares change whenever someone posts or boosts. Recalculating later would reject honest payments, so the payment is checked against what the server quoted. The signature is an HMAC with a secret derived from `BSV_SERVER_WIF`. **Changing that key strands payments in flight.**

**After it is live**

| What happens to the payment | Result |
|---|---|
| In a block, and the merkle proof matches a header from a second service | Final. The builder share starts and the cook can be forked |
| Refused by the network, and the second service does not show it in a block | Taken back; the name is free again |
| Not mined after 3 hours, and the second service does not have it | Taken back; the name is free again |
| A service is down or unclear | Nothing changes; checked again later |

Until it is final, a cook has no builder share and cannot be forked.

## 4. Data

**Tables** (created at start-up by `ensureCookTables`)

| Table | Holds |
|---|---|
| `cooks` | Live cooks only: `id`, `name`, `kind`, `pitch`, `live_url`, `lesson`, `parent_id`, `founder_post_id`, `status`, `activation_txid` (unique), `confirmed_height`, `merkle_path`, `payment_checked_at`, `created_at` |
| `cook_posts` | `post_id` → `cook_id`, one cook per post |
| `cook_claims` | Spawn and fork posts: `post_id`, `cook_id`, `name`, `pitch`, `parent_id`, `created_at` |

**On-chain.** One optional field, `cook`, on the existing `boot_split` record, present only on a fee payment. It adds a field and changes no existing one, so `v` stays 1.

**In the browser.** `opencook_pending_forks` in localStorage holds claims waiting for payment. A paid entry is marked settled and never deleted.

**Settings**

| Variable | Effect |
|---|---|
| `COOK_FEE_SATS` | The fee. Unset, invalid or under 1,000 = 1 BSV |
| `COOK_PAYMENTS_DISABLED` | `true` or `1` refuses quotes and activation, and hides Start and Fork. **Unset means open** |
| `LAUNCH_TS` | Existing setting. While it is unset the pool is empty, which changes who gets the 80% (section 6) |

## 5. Where the code is

| File | Job |
|---|---|
| `src/lib/cooks.ts` | Tags, names, post formats, the message the payer signs. Pure |
| `src/lib/cooks-db.ts` | Tables, filing posts, claims, activate, confirm, take back |
| `src/data/cooks-seed.ts` | The first 13 cooks. Uses post numbers from the live database; skips posts that do not exist |
| `src/lib/cook-quote.ts`, `src/services/fairness/cook-fee.ts` | Sign and build the quote |
| `src/lib/cook-payment.ts` | Read the outputs and record back from a raw transaction |
| `src/services/fairness/creator.ts` | The one place that decides who gets the 15% |
| `src/services/bsv/tx-status.ts`, `cook-confirm-sweep.ts` | Payment status, second opinion, confirm or take back |
| `src/services/bsv/fork-pay.ts`, `src/lib/pending-forks.ts` | The browser's payment flow and saved payments |
| `src/lib/cook-switch.ts` | The off-switch |
| `src/app/actions.ts` | `createPost` files the post; `activateFork` |
| `src/app/SideMenu.tsx`, `src/components/ForkModal.tsx`, `Feed.tsx`, `PostList.tsx`, `PostForm.tsx` | The screens |

Tests: `cooks.test.ts`, `cooks.integration.test.ts`, `cook-quote.test.ts`, `cook-payment.test.ts`, `cook-switch.test.ts`, `creator.test.ts`, `pending-forks.test.ts`, `tx-status.test.ts`.

## 6. Known gaps

- **While the pool is empty, a new cook costs its starter about 5% of the fee.** The other 95% goes to the boosted post, which is their own.
- **Two people can pay for the same name moments apart.** The first recorded payment wins. The other person's money has gone to contributors and cannot be refunded. The payment only works again if that name comes free.
- **Quotes never expire.**
- **A paid but unfinished cook can only be finished from the same browser.**
- **A name can be held for up to 3 hours** with a payment that is later replaced. It earns nothing in that time.
- **The cook list cannot be fully rebuilt from the chain.** The payment names its cook, but the fee, the quote and the claim's id are not on-chain.
- **The off-switch is open by default.**
- **Missing tests:** `fork-pay.ts`, a fee payment through the real `/api/boot-confirm`, and the off-switch on both endpoints.

## 7. Bringing it into this repo

The fork left `master` at `eb048c6`. A trial merge with `master` at `40049d9` conflicts in 14 files, mostly on the payment path. Both sides changed that path, so **the payment code should be ported by hand onto the send ledger, not merged as it is.**

**Must change in the port**

- **`fork-pay.ts` does not know the `pending` result.** `clientSideBoot` here can answer `pending` for a payment that is signed and stored but not yet accepted. The fork would report that as failed and could build a second payment. It must save the payment, wait for the ledger, and never rebuild.
- **The signed quote must be stored with the ledger entry,** so a payment that goes live later can still be activated.
- **`boot-confirm` answers must be handled,** including `TX_PENDING`.
- **`tx-status.ts` reads GorillaPool ARC directly.** It needs a matching rule for a payment sent any other way.

**Keep this repo's version**

| Same job in both | Keep |
|---|---|
| One spelling per public key | `canonical-pubkey.ts`, not the fork's `pubkey.ts` |
| One copy of server state | `process-global.ts`, not the fork's `process-state.ts` |
| Wallet, send ledger, boot-confirm | This repo's, adding only the `cook` field and the creator rule |

**Suggested order.** Each step stands on its own and follows "Review gates per kind of change" in DECISIONS.md.

| Step | Contents | Gate |
|---|---|---|
| 1 | Phone shell and post rows | UX |
| 2 | Search | UX |
| 3 | Cook feeds, read-only: tables, tags, seed list, menu | Money process: it changes `actions.ts` and the database |
| 4 | Builder share (`creator.ts`) | Money |
| 5 | Start and fork, with payments switched off | Money |
| 6 | Payments on, after sign-off and one real low-fee test | Money |

Steps 1 to 3 move no money and can be used without the rest. Follow CONTRIBUTING.md for credit when picking commits.

## 8. Try it

```bash
git fetch https://github.com/Challotes/opencook.git be0907153ac5a6c6cb107ba0e76e2caa926e2270
git switch --detach FETCH_HEAD
npm ci
npm test
npm run test:integration
npm run dev
```

Without `BSV_SERVER_WIF`, reading cooks, posting into them, claims and search work locally. Paying does not.

Check these by hand:

1. Post `OC<existing cook> hello`. It appears in the main feed and in that cook.
2. Post `OCsomethingnew hello`. It appears in the main feed only, and no cook is created.
3. Post `OCsomethingnew spawn`. A claim is recorded and the cook is not listed.
4. Set `COOK_PAYMENTS_DISABLED=true` and restart. Start and Fork disappear; reading and posting still work.

## 9. Decisions for the owner

1. The fee amount.
2. Whether a boost inside a cook should pay the builder instead of the post's author.
3. Whether new cooks should wait until the pool is open.
4. What the slower payer gets when two people pay for one name.
5. Whether cook payments should be off unless switched on.
