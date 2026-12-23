# Consideration Calendar

A calendar for noticing who asks how you're doing, and means it, before they need something from you.

- **Green check**: someone asked how you were, and meant it, before or without asking for anything.
- **Red X**: someone asked for a favor or needed something, with no concern for you.

Tap a button, add a comment if you like, and tap **OK**. The day takes that color and shape, or is split between the two if it has both. Counts show when there is more than one of a kind, and always on mixed days. The selected day's entries show below the calendar; tap one to edit or delete it. With a past day selected, the buttons add to that day. The **Year** view shows twelve months at once.

**Contacts** holds the people you record. Each has a name, a relationship and how they usually are with you, and a page with your history together: when they asked about you and when they only wanted something. **Settings → People → Track when I check in on people** adds your own check-ins to those pages. It is off to begin with, syncs with your account, and hides check-ins rather than deleting them when turned off. Naming someone on an entry is optional, and a new name is added to your contacts.

**Reminders** come around every year: birthdays, anniversaries, or any reason you type. Each can have a year, to show an age or a number of years, and advance notice. Add them from **Edit** on a contact's page. A bell at the top shows a dot when something is due and opens the Reminders screen.

**Nudges** ask you to check in on someone when it's been a while. Turn them on in **Settings → People**, which needs check-ins turned on, then turn them on for each person you want included. Each person can have their own period.

**Daily notification** (optional): your Worker sends one message through [ntfy](https://ntfy.sh) on days when something is due. It says "You have a reminder today." and never who or what it's about.

**Settings → Look** has eleven themes, each with light and dark versions, and switches for how mixed days and checks are drawn. The choices are saved per browser.

It is plain HTML, CSS and JavaScript with nothing to build. It works on its own in one browser. To sync across devices, add your own Cloudflare Worker and sign in with a token or Google.

## Files

```
├── index.html          Page and dialogs
├── css/styles.css      Themes and all styles
├── fonts/              Gabarito, served locally (SIL Open Font License)
├── js/
│   ├── theme.js        Themes and light/dark
│   ├── auth.js         Accounts: guest, token, Google. Request signing.
│   ├── reminders.js    Works out which reminders and nudges are due
│   └── app.js          Screens, local storage, encryption, sync
├── worker/worker.js    Cloudflare Worker (deployed separately)
└── README.md
```

## Setup

### 1. Publish the site

Push these files to a GitHub repository, then turn on **Settings → Pages** for the `main` branch, root folder. Any static host with HTTPS works.

### 2. Create the Worker

1. In the Cloudflare dashboard, create a Worker, replace its code with `worker/worker.js`, and deploy it.
2. Create a KV namespace.
3. In the Worker's settings, add these, then deploy again:

| Name | Type | Value |
|---|---|---|
| `CONSIDERATION_KV` | KV namespace binding | The namespace you created |
| `ALLOWED_ORIGINS` | Text variable | Your site's origin with no path, such as `https://you.github.io`. Separate several with commas. |
| `GOOGLE_CLIENT_ID` | Text variable | Only for Google sign-in |

### 3. Google sign-in (optional)

In Google Cloud Console, create an OAuth client ID of type **Web application**. Add your site's origin under **Authorized JavaScript origins**. No redirect URI is needed.

### 4. Connect the app

Open the site, choose **Settings → Set up sync**, and enter your Worker's address. The address is kept in that browser only. It isn't in the code, and it isn't part of the synced data.

Pick a token or Google, then choose a passphrase. On your other devices choose **Yes, load my account** and enter the same passphrase.

**Save your token and passphrase.** Without the token you can't reach a token account from a new device, and nobody can recover a forgotten passphrase.

### 5. Daily notifications (optional)

1. In your Worker, open **Settings → Triggers → Cron Triggers**, add one with the schedule `*/5 * * * *` (every 5 minutes). Cloudflare can take up to 15 minutes to start it. Without it, **Send a test** works but nothing is sent on its own.
2. Install the [ntfy](https://ntfy.sh) app on your phone.
3. In the calendar, open **Settings → People**, turn on **Send me a notification**, and choose a time. Copy the topic and subscribe to it in the ntfy app.
4. Tap **Send a test**, then **Save**.

How they behave:

- At most one a day. If ntfy can't be reached, the Worker keeps trying for an hour.
- A reminder with advance notice sends on the first day of notice and again on the day itself.
- A nudge sends on the day it's due, and again after the same period if you still haven't checked in.
- Something added for today, after today's time, shows in the app but doesn't send.
- February 29 falls on February 28 in years without one.
- Days are scheduled about 13 months ahead, and brought up to date whenever a device syncs. If no device opens the app for that long, notifications stop.
- Your own ntfy server must be reachable over HTTPS. For iPhones it also needs `upstream-base-url: "https://ntfy.sh"` in its configuration.

## Updating

**From version 2 to 3:** if you want notifications, replace the Worker's code with the new `worker/worker.js`, deploy it, and follow step 5 above. The bindings stay the same. Everything else works with the old Worker. Once one device has synced with version 3, devices on version 2 stop syncing and ask to be reloaded.


Replace the site's files with the new ones and reload the app on every device. Data from older versions moves over by itself. When you change a CSS or JavaScript file, raise the `?v=` number after its name in `index.html` so browsers fetch the new copy.

**Reload every device after an update.** A phone can keep an old page open for weeks. Settings shows the version at the bottom, so you can check that all devices match. Once one device has synced with version 3.1, older versions can't sync until they're reloaded. Version 1 only says that something went wrong; later ones say to reload. Before 3.1, a device still on version 1 could remove contacts from the synced copy. A device that still has them puts them back the next time it syncs.

## Security

Entries, contacts, check-ins and reminders are encrypted in the browser before they sync. The Worker refuses to store them any other way.

**Daily notifications are the exception.** The Worker has to act on them while your devices are off, so when they're on it stores these unencrypted: the days to notify you on, the time, your timezone, and your ntfy server, topic and access token. It doesn't get names, reasons, kinds of reminder, or which days are nudges. Someone who saw the list of days could still guess at patterns, such as a date that repeats every month. ntfy sees the topic, the fixed message, your app's address, and when each message is sent. Turning notifications off deletes all of this from the Worker.

- **Encryption.** Everything you record, including names, dates and types, is sealed with a random 256-bit key (AES-GCM). That key is sealed with one derived from your passphrase (PBKDF2-SHA256, 600,000 rounds). The passphrase is never stored or sent.
- **Token accounts.** The token stays on your devices. The Worker sees a fingerprint of it and a signing key derived from it.
- **Google accounts.** Google's ID token is checked once and not kept. The Worker then issues a random signing key, which **Sign out on all devices** cancels.
- **Requests** are signed, expire after five minutes, and are accepted only from `ALLOWED_ORIGINS`.

What someone with access to the Worker or its storage can see: account ids, when you sync, roughly how much data you have, and the notification details above if you use them. They could delete or replace the synced copy, but not read it.

What this doesn't protect against:

- **Someone using your unlocked device or browser profile.** Your data, the token and the data key are stored there unencrypted.
- **Other pages on the same origin.** Every GitHub Pages site under one `you.github.io` address shares browser storage. Use a custom domain if you host pages there that you don't trust.
- **Changed app code.** Anyone who can edit the published site could read what you type.
- **An old passphrase that leaked.** Changing it doesn't re-encrypt copies someone already took.

`HMAC_SALT` appears in both `js/auth.js` and `worker/worker.js`. It isn't a secret, but the two must match and must not change once you have accounts.
