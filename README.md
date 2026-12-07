# TRS Platform — live site

Two static pages. No server, no build step, no secrets in this repo.

## Live addresses

| Page | Address | Who uses it |
|---|---|---|
| Aloha enquiry form | https://TRSstrategypartners.github.io/TRS-platform/ | the public |
| Command Center | https://TRSstrategypartners.github.io/TRS-platform/admin/ | TRS only, after sign-in |

`form/` is a duplicate of the root form, kept only because the link was shared
once in that shape. The root is the real one.

## How it actually works

Nothing here does any work. Every page is a plain HTML file that talks to
Supabase in the browser.

- The **form** calls one database function, `submit_enquiry`. It can create an
  enquiry and read nothing back.
- The **dashboard** signs in with Supabase Auth and reads only the rows the
  signed-in user is a member of.

Customer data, credentials and business logic all live in Supabase — never in
this repository.

## What is safe to be public here

The only key in these files is Supabase's **publishable** key. It is designed
to be public: it can call the intake function and nothing else. It cannot read
a single row.

Never add a `service_role` key, a Brevo key, a database password, or a personal
access token to this repo.

## If something breaks

| Symptom | Cause |
|---|---|
| 404 on both links | Pages is off, or the repo went private again |
| Blank page | Pages is still building — wait 2 minutes |
| Form says "not accepting" | the business slug no longer matches `aloha` |
| Sign-in fails | wrong password, or the user is unconfirmed in Supabase |
| Signed in but all zeros | the user is not a member of any business |
| No email after a submission | Brevo key, sender verification, or the dispatcher cron |

## Changing the pages

Edit the file on GitHub and commit. Pages rebuilds in about a minute.

Keep a copy of any working version before editing — there is no staging site.
